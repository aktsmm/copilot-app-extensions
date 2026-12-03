import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const mock = `
export class CanvasError extends Error {
	constructor(code, message) { super(message); this.code = code; }
}
export function createCanvas(canvas) { return canvas; }
export async function joinSession(options) {
	const config = globalThis.__fusionTestConfig;
	config.canvases = options.canvases;
	return {
		on(handler) { config.onEvent = handler; },
		async getEvents() {
			for (const event of config.live) config.onEvent(event);
			if (config.error) throw new Error(config.error);
			return config.history;
		},
		async log(message) { config.logs.push(message); },
	};
}
`;
const mockUrl = `data:text/javascript,${encodeURIComponent(mock)}`;
const loader = `
export async function resolve(specifier, context, nextResolve) {
	if (specifier === '@github/copilot-sdk/extension') return { url: ${JSON.stringify(mockUrl)}, shortCircuit: true };
	return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(loader)}`, import.meta.url);

function fixture(type, data, id, timestamp) {
	return { type, data, id, timestamp };
}

async function load(config, name) {
	globalThis.__fusionTestConfig = { history: [], live: [], logs: [], ...config };
	const url = new URL('../extension.mjs', import.meta.url);
	url.searchParams.set('test', name);
	await import(url.href);
	return globalThis.__fusionTestConfig;
}

test('extension merges replay and live events, opens idempotently and preserves active work on clear', async () => {
	const at = '2026-01-01T00:00:00.000Z';
	const done = fixture('session.fusion_resolved', {
		fusionId: 'done', pattern: 'single', phasePlan: [], primaryModel: 'model-a',
	}, 'done-route', at);
	const completed = fixture('session.fusion_completed', {
		fusionId: 'done', outcome: 'completed', finalSourceModel: 'model-a',
	}, 'done-finish', at);
	const started = fixture('session.fusion_route_started', { attemptId: 'attempt' }, 'start', at);
	const routed = fixture('session.fusion_resolved', {
		fusionId: 'active', pattern: 'single', phasePlan: [], primaryModel: 'model-b',
	}, 'route', at);
	const config = await load({ history: [done, completed, routed], live: [started, routed] }, 'normal');
	const canvas = config.canvases[0];
	assert.equal(canvas.id, 'copilot-fusion-live-monitor');
	const first = await canvas.open({ instanceId: 'one' });
	try {
		const second = await canvas.open({ instanceId: 'one' });
		assert.equal(second.url, first.url);
		assert.equal((await fetch(first.url)).status, 200);
		const status = await canvas.actions.find(a => a.name === 'get_status').handler();
		assert.equal(status.historyStatus, 'available');
		assert.deepEqual(status.turns.map(t => t.fusionId), ['done', 'active']);
		assert.equal(status.current.fusionId, 'active');
		const result = await canvas.actions.find(a => a.name === 'clear_history').handler();
		assert.equal(result.removed, 1);
		const current = await canvas.actions.find(a => a.name === 'get_status').handler();
		assert.deepEqual(current.turns.map(t => t.fusionId), ['active']);
	} finally {
		await canvas.onClose({ instanceId: 'one' });
	}
});

test('history read failures are reported without blocking live updates', async () => {
	const config = await load({ error: 'history unavailable' }, 'history-error');
	const canvas = config.canvases[0];
	const opened = await canvas.open({ instanceId: 'two' });
	try {
		const state = await (await fetch(new URL('api/state', opened.url))).json();
		assert.equal(state.historyStatus, 'unavailable');
		assert.match(config.logs[0], /history backfill failed/);
		config.onEvent(fixture('session.fusion_resolved', {
			fusionId: 'live', pattern: 'single', phasePlan: [], primaryModel: 'model-a',
		}, 'live-route', '2026-01-01T00:00:01.000Z'));
		const live = await canvas.actions.find(a => a.name === 'get_status').handler();
		assert.equal(live.current.fusionId, 'live');
	} finally {
		await canvas.onClose({ instanceId: 'two' });
	}
});
