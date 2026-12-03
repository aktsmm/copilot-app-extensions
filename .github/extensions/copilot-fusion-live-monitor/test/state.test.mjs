import test from 'node:test';
import assert from 'node:assert/strict';
import {
	applyEvent, clearHistory, createState, isFusionEvent, markUnobservedHistory, mergeEvents, summarize,
} from '../state.mjs';

const time = '2026-01-01T00:00:00.000Z';
const event = (type, data = {}, extra = {}) => ({ type, data, timestamp: time, ...extra });
const step = kind => ({ kind, role: kind, scope: kind === 'critic' ? 'review' : 'root', conditional: false });
const resolved = (fusionId, pattern, phasePlan, extra = {}) => event('session.fusion_resolved', {
	fusionId, pattern, phasePlan, primaryModel: 'model-a', secondaryModel: 'model-b', ...extra,
});
const phase = (type, fusionId, phaseId, phaseKind, extra = {}) => event(type, {
	fusionId, phaseId, phaseKind, model: 'model-a', pattern: 'critique', ...extra,
});

test('phase-free Single is inferred only from an explicitly empty Single plan', () => {
	const state = createState();
	applyEvent(state, event('session.start', { selectedModel: 'fusion' }));
	applyEvent(state, resolved('one', 'single', []));
	applyEvent(state, resolved('unknown-plan', 'single', undefined));
	applyEvent(state, resolved('other-empty', 'cascade', []));
	assert.equal(state.sessionModel, 'fusion');
	assert.equal(state.turns[0].slots[0].status, 'running');
	assert.deepEqual(state.turns[1].slots, []);
	assert.deepEqual(state.turns[2].slots, []);

	applyEvent(state, event('session.fusion_completed', {
		fusionId: 'one', pattern: 'single', outcome: 'completed', durationMs: 120, finalSourceModel: 'model-a',
	}));
	assert.equal(state.turns[0].slots[0].status, 'succeeded');
	assert.equal(state.turns[0].slots[0].durationMs, 120);
});

test('Critique keeps independent critic identities, including repeated model IDs', () => {
	const state = createState();
	applyEvent(state, resolved('critique', 'critique', [step('draft'), step('critic'), step('revision')], {
		critics: [{ phaseId: 'c1', model: 'reviewer' }, { phaseId: 'c2', model: 'reviewer' }],
	}));
	const turn = state.turns[0];
	assert.deepEqual(turn.slots.map(s => s.kind), ['draft', 'critic', 'critic', 'revision']);
	assert.deepEqual(turn.slots.filter(s => s.kind === 'critic').map(s => s.phaseId), ['c1', 'c2']);

	applyEvent(state, phase('assistant.fusion_phase_started', 'critique', 'c2', 'critic', { model: 'reviewer' }));
	applyEvent(state, phase('assistant.fusion_phase_completed', 'critique', 'c2', 'critic', {
		model: 'reviewer', status: 'succeeded', durationMs: 20,
	}));
	assert.equal(turn.slots.find(s => s.phaseId === 'c1').status, 'planned');
	assert.equal(turn.slots.find(s => s.phaseId === 'c2').status, 'succeeded');
});

test('completed turns do not expose phase content, verdicts, router hints or provider errors', () => {
	const state = createState();
	const secret = 'PRIVATE_PROMPT_OR_PROVIDER_DETAIL';
	applyEvent(state, resolved('private', 'cascade', [step('primary'), step('judge')], { hint: secret }));
	applyEvent(state, phase('assistant.fusion_phase_started', 'private', 'p1', 'primary'));
	applyEvent(state, phase('assistant.fusion_phase_completed', 'private', 'p1', 'primary', {
		content: secret, verdict: secret, usage: { inputTokens: 2, outputTokens: 3, extra: secret },
	}));
	applyEvent(state, phase('assistant.fusion_phase_failed', 'private', 'j1', 'judge', {
		reason: 'provider_error', errorMessage: secret,
	}));
	applyEvent(state, event('session.fusion_completed', {
		fusionId: 'private', outcome: 'completed', errorMessage: secret, finalSourceModel: 'model-a',
	}));
	const turn = state.turns[0];
	assert.equal(turn.slots[0].hasVerdict, true);
	assert.deepEqual(turn.slots[0].usage, { inputTokens: 2, outputTokens: 3 });
	assert.equal(turn.slots[1].error, 'provider_error');
	assert.equal(JSON.stringify(summarize(state)).includes(secret), false);
});

test('history clearing retains all active turns and terminal events do not leave phases running', () => {
	const state = createState();
	applyEvent(state, resolved('done', 'single', []));
	applyEvent(state, event('session.fusion_completed', { fusionId: 'done', outcome: 'completed' }));
	applyEvent(state, resolved('active-a', 'cascade', [step('primary'), step('judge')]));
	applyEvent(state, resolved('active-b', 'single', []));
	assert.equal(summarize(state).activeTurns.length, 2);
	assert.equal(clearHistory(state), 1);
	assert.deepEqual(state.turns.map(t => t.fusionId), ['active-a', 'active-b']);

	applyEvent(state, phase('assistant.fusion_phase_started', 'active-a', 'a', 'primary'));
	applyEvent(state, event('session.fusion_completed', { fusionId: 'active-a', outcome: 'completed' }));
	assert.deepEqual(state.turns[0].slots.map(s => s.status), ['unconfirmed', 'skipped']);
	applyEvent(state, event('session.idle'));
	assert.equal(state.turns[1].status, 'unconfirmed');
	assert.equal(summarize(state).activeTurns.length, 0);
});

test('historical incomplete turns are unconfirmed until a live phase is observed', () => {
	const state = createState();
	applyEvent(state, resolved('old', 'critique', [step('draft')]));
	applyEvent(state, resolved('live', 'single', []));
	markUnobservedHistory(state, new Set(['live']));
	assert.equal(state.turns[0].status, 'unconfirmed');
	assert.equal(state.turns[1].status, 'running');
	applyEvent(state, phase('assistant.fusion_phase_activity', 'old', 'draft-1', 'draft', {
		activity: 'model_output', totalResponseSizeBytes: 16,
	}));
	assert.equal(state.turns[0].status, 'running');
	assert.equal(state.turns[0].slots[0].activity.outputBytes, 16);
});

test('legacy routing failure adopts its uniquely matching fallback phase', () => {
	const state = createState();
	applyEvent(state, event('session.fusion_route_started', { attemptId: 'attempt' }));
	applyEvent(state, event('session.fusion_route_failed', {
		attemptId: 'attempt', fallbackModel: 'fallback', reason: 'routing_failed', errorMessage: 'private',
	}));
	applyEvent(state, phase('assistant.fusion_phase_started', 'fallback-turn', 'fallback-phase', 'primary', {
		model: 'fallback', pattern: 'single',
	}));
	assert.equal(state.turns.length, 1);
	assert.equal(state.turns[0].fusionId, 'fallback-turn');
	assert.equal(state.turns[0].slots[0].status, 'running');
	assert.equal(JSON.stringify(state).includes('private'), false);

	const missedStart = createState();
	applyEvent(missedStart, event('session.fusion_route_failed', {
		attemptId: 'old-attempt', fallbackModel: 'fallback', reason: 'routing_failed',
	}));
	applyEvent(missedStart, event('assistant.fusion_phase_activity', {
		fusionId: 'old-fallback', phaseId: 'phase', phaseKind: 'primary', activity: 'model_output',
	}));
	assert.equal(missedStart.turns.length, 1);
	assert.equal(missedStart.turns[0].fusionId, 'old-fallback');
});

test('backfill and buffered live events are merged in timestamp and lifecycle order', () => {
	const started = event('session.fusion_route_started', { attemptId: 'a' }, { id: 'start' });
	const routed = { ...resolved('f', 'single', []), id: 'route' };
	const done = event('session.fusion_completed', { fusionId: 'f', outcome: 'completed' }, { id: 'done' });
	assert.deepEqual(mergeEvents([routed, done], [started, routed]).map(e => e.type), [
		'session.fusion_route_started', 'session.fusion_resolved', 'session.fusion_completed',
	]);
	const idle = event('session.idle', {}, { id: 'idle' });
	const next = { ...resolved('next', 'single', []), id: 'next' };
	assert.deepEqual(mergeEvents([], [idle, next]).map(e => e.id), ['idle', 'next']);
	assert.equal(isFusionEvent('session.idle'), true);
	assert.equal(isFusionEvent('assistant.message'), false);
});
