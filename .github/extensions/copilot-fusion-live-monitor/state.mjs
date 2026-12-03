const MAX_TURNS = 30;
const ACTIVE_STATUSES = new Set(['routing', 'running', 'committing']);

export function createState() {
	return { sessionModel: null, turns: [], seq: 0 };
}

export function isFusionEvent(type) {
	return typeof type === 'string' && (type.startsWith('session.fusion_') || type.startsWith('assistant.fusion_phase_') ||
		['session.start', 'session.resume', 'session.model_change', 'session.idle'].includes(type));
}

export function mergeEvents(history, live) {
	const result = [];
	const livePositions = new Map(live.map((event, index) => [event.id, index]).filter(([id]) => id));
	let i = 0;
	let j = 0;
	while (i < history.length && j < live.length) {
		const past = history[i];
		const next = live[j];
		if (past.id && past.id === next.id) {
			result.push(past);
			i++;
			j++;
			continue;
		}
		const byTime = String(past.timestamp ?? '').localeCompare(String(next.timestamp ?? ''));
		const liveMatch = livePositions.get(past.id);
		if (byTime > 0 || (byTime === 0 && liveMatch !== undefined && liveMatch >= j)) result.push(live[j++]);
		else result.push(history[i++]);
	}
	return result.concat(history.slice(i), live.slice(j));
}

export function clearHistory(state) {
	const before = state.turns.length;
	state.turns = state.turns.filter(t => ACTIVE_STATUSES.has(t.status));
	return before - state.turns.length;
}

export function markUnobservedHistory(state, observedIds) {
	for (const turn of state.turns) {
		if (!ACTIVE_STATUSES.has(turn.status) || observedIds.has(turn.fusionId)) continue;
		turn.status = 'unconfirmed';
		for (const slot of turn.slots) {
			if (slot.status === 'running') slot.status = 'unconfirmed';
		}
	}
	pruneTurns(state);
}

function reasonCode(value) {
	return typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(value) ? value : null;
}

function phaseUsage(usage) {
	if (!usage || typeof usage !== 'object') return null;
	const result = {};
	for (const key of ['requestCount', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'totalNanoAiu']) {
		if (typeof usage[key] === 'number' && Number.isFinite(usage[key])) result[key] = usage[key];
	}
	return result;
}

function pruneTurns(state) {
	while (state.turns.length > MAX_TURNS) {
		const index = state.turns.findIndex(t => !ACTIVE_STATUSES.has(t.status));
		if (index < 0) break;
		state.turns.splice(index, 1);
	}
}

function findTurn(state, fusionId) {
	return state.turns.find(t => t.fusionId === fusionId);
}

function newTurn(state, fusionId, startedAt, agentId) {
	const turn = {
		fusionId, agentId: agentId ?? null, status: 'routing', startedAt, endedAt: null,
		pattern: null, hint: null, policy: null, ruleId: null, syntheticModel: null,
		models: {}, routingLatencyMs: null, slots: [], outcome: null, degradedReason: null,
		finalSourceModel: null, totals: null, reviewSkippedReason: null, error: null,
	};
	state.turns.push(turn);
	pruneTurns(state);
	return turn;
}

function buildSlots(data, at) {
	const critics = Array.isArray(data.critics) ? data.critics : [];
	let criticIndex = 0;
	const plan = Array.isArray(data.phasePlan) ? data.phasePlan : null;
	if (plan?.length === 0 && data.pattern === 'single') {
		return [{ kind: 'primary', role: 'solver', scope: 'root', conditional: false, model: data.primaryModel, status: 'running', startedAt: at, phaseFree: true }];
	}
	if (!plan) return [];
	const lastCriticIndex = plan.findLastIndex(step => step.kind === 'critic');
	const modelFor = kind => {
		switch (kind) {
			case 'primary': case 'draft': case 'revision': return { model: data.primaryModel };
			case 'judge': return { model: data.judgeModel ?? data.secondaryModel };
			case 'repair': return { model: data.repairModel ?? data.secondaryModel };
			case 'critic': return { model: data.secondaryModel };
			case 'follow_up': return { model: data.followUpModel };
			default: return { model: null };
		}
	};
	const makeSlot = (step, model) => ({
		kind: step.kind, role: step.role, scope: step.scope, conditional: !!step.conditional,
		status: 'planned', ...model,
	});
	return plan.flatMap((step, index) => {
		if (step.kind !== 'critic' || !critics.length) return [makeSlot(step, modelFor(step.kind))];
		const assigned = [];
		if (criticIndex < critics.length) assigned.push(critics[criticIndex++]);
		if (index === lastCriticIndex) assigned.push(...critics.slice(criticIndex));
		return assigned.map(critic => makeSlot(step, {
			model: critic.model, phaseId: critic.phaseId, reasoningEffort: critic.reasoningEffort,
		}));
	});
}

function claimSlot(turn, d) {
	let slot = turn.slots.find(s => s.phaseId && s.phaseId === d.phaseId);
	if (!slot) slot = turn.slots.find(s => s.kind === d.phaseKind && s.status === 'planned' && !s.phaseId);
	if (!slot) {
		slot = { kind: d.phaseKind, role: d.role, scope: d.conversationScope, conditional: false, model: d.model, status: 'planned' };
		turn.slots.push(slot);
	}
	slot.phaseId = d.phaseId;
	if (d.model) slot.model = d.model;
	if (d.role) slot.role = d.role;
	if (d.conversationScope) slot.scope = d.conversationScope;
	if (d.reasoningEffort) slot.reasoningEffort = d.reasoningEffort;
	return slot;
}

function findPhaseTurn(state, d, at, agentId) {
	let turn = findTurn(state, d.fusionId);
	if (!turn && d.phaseKind === 'primary') {
		const candidates = state.turns.filter(t => t.legacyRouteFailure && ACTIVE_STATUSES.has(t.status) &&
			t.agentId === (agentId ?? null) && (!d.model || t.models.fallback === d.model));
		if (candidates.length === 1) {
			turn = candidates[0];
			turn.fusionId = d.fusionId;
			turn.legacyRouteFailure = false;
		}
	}
	return turn ?? newTurn(state, d.fusionId, at, agentId);
}

export function applyEvent(state, event) {
	const d = event?.data ?? {};
	const at = event?.timestamp ?? new Date().toISOString();
	state.seq++;
	switch (event?.type) {
		case 'session.start':
		case 'session.resume':
			state.sessionModel = d.selectedModel ?? state.sessionModel;
			return;
		case 'session.model_change':
			state.sessionModel = d.newModel ?? state.sessionModel;
			return;
		case 'session.idle':
			for (const turn of state.turns) {
				if (!ACTIVE_STATUSES.has(turn.status) || (event.agentId && turn.agentId !== event.agentId)) continue;
				turn.status = 'unconfirmed';
				turn.endedAt = at;
				for (const slot of turn.slots) {
					if (slot.status === 'running' || slot.status === 'planned') slot.status = 'unconfirmed';
				}
			}
			pruneTurns(state);
			return;
		case 'session.fusion_route_started': {
			const turn = findTurn(state, d.attemptId) ?? newTurn(state, d.attemptId, at, event.agentId);
			turn.syntheticModel = d.syntheticModel ?? turn.syntheticModel;
			turn.policy = d.policy ?? turn.policy;
			return;
		}
		case 'session.fusion_route_failed': {
			const id = d.fusionId ?? d.attemptId;
			let turn = findTurn(state, id);
			if (!turn) {
				const pending = state.turns.find(t => t.status === 'routing' && t.fusionId === d.attemptId);
				if (pending) { pending.fusionId = id; turn = pending; } else turn = newTurn(state, id, at, event.agentId);
			}
			turn.status = 'running';
			turn.degradedReason = reasonCode(d.reason);
			turn.error = reasonCode(d.reason);
			turn.syntheticModel = d.syntheticModel;
			turn.models.fallback = d.fallbackModel;
			turn.legacyRouteFailure = !d.fusionId;
			turn.pattern = turn.pattern ?? 'single';
			turn.hint = 'Routing failed; running the fallback model.';
			if (!turn.slots.length) turn.slots = [{ kind: 'primary', role: 'solver', scope: 'root', conditional: false, model: d.fallbackModel, status: 'planned' }];
			return;
		}
		case 'session.fusion_resolved': {
			let turn = findTurn(state, d.fusionId);
			if (!turn) {
				// The route started under an attemptId; adopt it under the durable fusionId.
				const pending = state.turns.find(t => t.status === 'routing' && t.pattern === null && (t.agentId ?? null) === (event.agentId ?? null));
				if (pending) { pending.fusionId = d.fusionId; turn = pending; } else turn = newTurn(state, d.fusionId, at, event.agentId);
			}
			Object.assign(turn, {
				status: 'running', pattern: d.pattern, policy: d.policy, ruleId: d.ruleName ?? d.ruleId ?? null,
				syntheticModel: d.syntheticModel, routingLatencyMs: d.routingLatencyMs ?? null,
				models: {
					primary: d.primaryModel, secondary: d.secondaryModel, judge: d.judgeModel, repair: d.repairModel,
					fallback: d.fallbackModel, followUp: d.followUpModel,
				},
				reasoningEffort: d.primaryReasoningEffort ?? null,
				slots: buildSlots(d, at),
			});
			return;
		}
		case 'assistant.fusion_phase_started': {
			const turn = findPhaseTurn(state, d, at, event.agentId);
			turn.pattern = turn.pattern ?? d.pattern;
			turn.status = 'running';
			turn.endedAt = null;
			const slot = claimSlot(turn, d);
			Object.assign(slot, { status: 'running', startedAt: at, activity: { outputBytes: 0, toolsStarted: 0, toolsDone: 0 } });
			return;
		}
		case 'assistant.fusion_phase_activity': {
			const turn = findPhaseTurn(state, d, at, event.agentId);
			turn.pattern = turn.pattern ?? d.pattern;
			turn.status = 'running';
			turn.endedAt = null;
			const slot = claimSlot(turn, d);
			slot.status = 'running';
			slot.activity ??= { outputBytes: 0, toolsStarted: 0, toolsDone: 0 };
			if (d.activity === 'model_output' && typeof d.totalResponseSizeBytes === 'number') slot.activity.outputBytes = d.totalResponseSizeBytes;
			if (d.activity === 'tool_started') slot.activity.toolsStarted++;
			if (d.activity === 'tool_completed') slot.activity.toolsDone++;
			slot.lastActivityAt = at;
			return;
		}
		case 'assistant.fusion_phase_completed':
		case 'assistant.fusion_phase_failed': {
			const turn = findPhaseTurn(state, d, at, event.agentId);
			const slot = claimSlot(turn, d);
			const failed = event.type.endsWith('failed');
			slot.status = failed ? 'failed' : d.status ?? 'succeeded';
			slot.durationMs = d.durationMs ?? null;
			slot.endedAt = at;
			slot.hasVerdict = d.verdict != null;
			slot.usage = phaseUsage(d.usage);
			if (failed) slot.error = reasonCode(d.reason) ?? 'unknown';
			return;
		}
		case 'session.fusion_commit_started': {
			const turn = findTurn(state, d.fusionId);
			if (turn) turn.status = 'committing';
			return;
		}
		case 'session.fusion_completed': {
			const turn = findTurn(state, d.fusionId) ?? newTurn(state, d.fusionId, at, event.agentId);
			turn.status = d.outcome ?? 'completed';
			turn.outcome = d.outcome;
			turn.endedAt = at;
			turn.pattern = turn.pattern ?? d.pattern;
			turn.degradedReason = reasonCode(d.degradedReason) ?? turn.degradedReason;
			turn.finalSourceModel = d.finalSourceModel ?? null;
			turn.reviewSkippedReason = reasonCode(d.reviewSkippedReason);
			turn.error = reasonCode(d.failureReason) ?? turn.error;
			turn.totals = {
				durationMs: d.durationMs, requestCount: d.requestCount, phaseCount: d.phaseCount, inputTokens: d.inputTokens,
				outputTokens: d.outputTokens, cachedTokens: d.cachedTokens, nanoAiu: d.totalNanoAiu,
			};
			for (const slot of turn.slots) {
				if (slot.phaseFree) {
					slot.status = d.outcome === 'completed' ? 'succeeded' : (d.outcome === 'cancelled' ? 'cancelled' : 'failed');
					slot.endedAt = at;
					slot.durationMs = d.durationMs;
					if (d.finalSourceModel) slot.model = d.finalSourceModel;
				} else if (slot.status === 'planned') slot.status = 'skipped';
				else if (slot.status === 'running') slot.status = 'unconfirmed';
			}
			pruneTurns(state);
			return;
		}
		default:
			return;
	}
}

export function summarize(state) {
	const activeTurns = state.turns.filter(t => ACTIVE_STATUSES.has(t.status));
	return { sessionModel: state.sessionModel, current: activeTurns.at(-1) ?? null, activeTurns, turns: state.turns };
}
