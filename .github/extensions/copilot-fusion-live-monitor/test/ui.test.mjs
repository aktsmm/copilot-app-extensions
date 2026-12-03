import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class Element {
	constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.textContent = ''; }
	append(...children) { this.children.push(...children); }
	replaceChildren(...children) { this.children = children; }
	querySelectorAll() { return []; }
}

test('UI separates all simultaneous active turns from history and reports unavailable backfill', async () => {
	const nodes = Object.fromEntries(['conn', 'history-warning', 'now', 'history', 'hist-count'].map(id => [id, new Element('div')]));
	let source;
	class EventSource {
		constructor() { source = this; }
	}
	const document = {
		getElementById: id => nodes[id],
		createElement: tag => new Element(tag),
		querySelectorAll: () => [],
	};
	const code = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
	vm.runInNewContext(code, { document, EventSource, setInterval() {}, Date, Number, Set });
	const turn = (fusionId, status) => ({
		fusionId, status, pattern: 'single', slots: [], models: {}, startedAt: '2026-01-01T00:00:00.000Z',
	});
	const activeTurns = [turn('active-one', 'running'), turn('active-two', 'running')];
	const previous = turn('done', 'completed');
	source.onmessage({ data: JSON.stringify({
		activeTurns, current: activeTurns[1], turns: [previous, ...activeTurns], historyStatus: 'unavailable',
	}) });
	assert.equal(nodes.now.children.length, 2);
	assert.equal(nodes.history.children.length, 1);
	assert.equal(nodes.history.children[0].dataset.id, 'done');
	assert.equal(nodes['history-warning'].hidden, false);
	assert.match(nodes['history-warning'].textContent, /取得できません/);
});
