import { CanvasError, createCanvas, joinSession } from '@github/copilot-sdk/extension';
import declaration from './extension.json' with { type: 'json' };
import { applyEvent, clearHistory, createState, isFusionEvent, markUnobservedHistory, mergeEvents, summarize } from './state.mjs';
import { startServer } from './server.mjs';

const state = createState();
const seenIds = new Set();
const openInstances = new Set();
let server = null;
let serverStarting = null;
let broadcastTimer = null;
let backfillFinished = false;
let historyStatus = 'loading';
const pendingLive = [];

function ingest(event) {
	if (!isFusionEvent(event?.type)) return;
	if (event.id) {
		if (seenIds.has(event.id)) return;
		seenIds.add(event.id);
		if (seenIds.size > 5000) seenIds.delete(seenIds.values().next().value);
	}
	applyEvent(state, event);
	scheduleBroadcast();
}

function scheduleBroadcast() {
	if (!server || broadcastTimer) return;
	broadcastTimer = setTimeout(() => { broadcastTimer = null; server?.broadcast(); }, 80);
}

const snapshot = () => ({ ...summarize(state), historyStatus, updatedAt: new Date().toISOString() });

async function ensureServer() {
	if (server) return server;
	serverStarting ??= startServer(snapshot).then(s => { server = s; return s; }).finally(() => { serverStarting = null; });
	return serverStarting;
}

const actionHandlers = {
	get_status: async () => snapshot(),
	clear_history: async () => {
		const removed = clearHistory(state);
		scheduleBroadcast();
		return { cleared: true, removed };
	},
};

// Subscribe before backfill so no live event is lost; replay buffered ones afterwards.
const session = await joinSession({
	canvases: declaration.canvases.map(canvas => createCanvas({
		...canvas,
		actions: canvas.actions.map(action => ({ ...action, handler: actionHandlers[action.name] })),
		open: async ({ instanceId }) => {
			try {
				const s = await ensureServer();
				openInstances.add(instanceId);
				return { url: s.url };
			} catch (err) {
				throw new CanvasError('server_start_failed', `Could not start the local monitor server: ${err?.message ?? err}`);
			}
		},
		onClose: async ({ instanceId }) => {
			openInstances.delete(instanceId);
			if (openInstances.size === 0 && server) {
				const s = server;
				server = null;
				await s.close();
			}
		},
	})),
});

session.on(event => {
	if (!backfillFinished) { if (isFusionEvent(event?.type)) pendingLive.push(event); return; }
	ingest(event);
});

try {
	const history = await session.getEvents();
	const live = pendingLive.splice(0);
	for (const event of mergeEvents(history, live)) ingest(event);
	const observedIds = new Set(live.flatMap(event => [event.data?.fusionId, event.data?.attemptId]).filter(Boolean));
	markUnobservedHistory(state, observedIds);
	historyStatus = 'available';
} catch (err) {
	historyStatus = 'unavailable';
	await session.log(`fusion-live-monitor: history backfill failed: ${err?.message ?? err}`);
}
backfillFinished = true;
for (const event of pendingLive.splice(0)) ingest(event);
