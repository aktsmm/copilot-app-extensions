import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');
const ASSETS = {
	'/': ['index.html', 'text/html; charset=utf-8'],
	'/app.js': ['app.js', 'text/javascript; charset=utf-8'],
	'/style.css': ['style.css', 'text/css; charset=utf-8'],
};

export async function startServer(getSnapshot) {
	const assets = new Map(await Promise.all(Object.entries(ASSETS).map(async ([route, [file, type]]) =>
		[route, { body: await readFile(path.join(UI_DIR, file)), type }])));
	const clients = new Set();
	let port = 0;

	const server = http.createServer((req, res) => {
		// Reject unexpected Host headers so a DNS-rebinding page cannot read the stream.
		if (req.headers.host !== `127.0.0.1:${port}`) { res.writeHead(403).end(); return; }
		if (req.method !== 'GET') { res.writeHead(405).end(); return; }
		res.setHeader('content-security-policy', "default-src 'self'; object-src 'none'; base-uri 'none'");
		res.setHeader('x-content-type-options', 'nosniff');
		res.setHeader('referrer-policy', 'no-referrer');
		const pathname = req.url.split('?', 1)[0];
		if (pathname === '/api/state') {
			res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
			res.end(JSON.stringify(getSnapshot()));
			return;
		}
		if (pathname === '/api/stream') {
			res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
			res.write(`data: ${JSON.stringify(getSnapshot())}\n\n`);
			clients.add(res);
			req.on('close', () => clients.delete(res));
			return;
		}
		const asset = assets.get(pathname);
		if (!asset) { res.writeHead(404).end(); return; }
		res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
		res.end(asset.body);
	});

	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});
	port = server.address().port;

	const heartbeat = setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 15000);
	heartbeat.unref();

	return {
		url: `http://127.0.0.1:${port}/`,
		broadcast() {
			const payload = `data: ${JSON.stringify(getSnapshot())}\n\n`;
			for (const c of clients) c.write(payload);
		},
		async close() {
			clearInterval(heartbeat);
			for (const c of clients) c.end();
			clients.clear();
			await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		},
	};
}
