import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function* files(dir) {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const target = path.join(dir, entry.name);
		if (entry.isDirectory()) yield* files(target);
		else yield target;
	}
}

test('every extension file is below the installer size limit', async () => {
	const oversized = [];
	for await (const file of files(root)) {
		const { size } = await stat(file);
		if (size >= 1_000_000) oversized.push(path.relative(root, file));
	}
	assert.deepEqual(oversized, []);
});
