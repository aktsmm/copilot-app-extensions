import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer } from '../server.mjs';

test('local server serves assets and broadcasts state while rejecting other hosts', async t => {
	let state = { current: 'first' };
	const server = await startServer(() => state);
	t.after(() => server.close());

	const page = await fetch(server.url);
	assert.equal(page.status, 200);
	assert.match(await page.text(), /Copilot Fusion Live Monitor/);
	assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
	assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
	assert.equal(page.headers.get('referrer-policy'), 'no-referrer');

	const api = await fetch(new URL('api/state', server.url));
	assert.deepEqual(await api.json(), { current: 'first' });
	assert.equal(api.headers.get('cache-control'), 'no-store');
	assert.equal((await fetch(new URL('missing', server.url))).status, 404);
	assert.equal((await fetch(server.url, { method: 'POST' })).status, 405);
	const foreignHostStatus = await new Promise((resolve, reject) => {
		http.get(server.url, { headers: { host: 'example.test' } }, response => {
			response.resume();
			resolve(response.statusCode);
		}).on('error', reject);
	});
	assert.equal(foreignHostStatus, 403);

	const stream = await fetch(new URL('api/stream', server.url));
	assert.match(stream.headers.get('content-type'), /text\/event-stream/);
	const reader = stream.body.getReader();
	const decoder = new TextDecoder();
	assert.match(decoder.decode((await reader.read()).value), /"current":"first"/);
	state = { current: 'second' };
	server.broadcast();
	assert.match(decoder.decode((await reader.read()).value), /"current":"second"/);
	await reader.cancel();
});
