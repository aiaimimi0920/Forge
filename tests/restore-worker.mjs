// Pipe protocol from tests.test_managed; the Worker runs in-process, not on a listening URL.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { getPlatformProxy } from 'wrangler';
import worker from '../server/index.js';

const phase = process.argv[2];
const root = process.env.FORGE_RESTORE_ROOT;
assert(root && ['seed', 'missing', 'verify'].includes(phase));
assert.equal(resolve(), resolve(root, phase === 'seed' ? 'source' : 'restored'));
const archive = resolve(root, 'objects.json');
const digest = (text) => createHash('sha256').update(text).digest('hex');

async function snapshots(store) {
  const { objects, truncated } = await store.list();
  assert.equal(truncated, false);
  const entries = [];
  for (const { key } of objects) {
    const text = await (await store.get(key)).text();
    assert.equal(digest(text), key);
    entries.push([key, text]);
  }
  return entries;
}

// Give a stalled pipe or local runtime a finite lifetime.
setTimeout(() => process.exit(2), 90000).unref();
const proxy = await getPlatformProxy({
  configPath: resolve('wrangler.json'),
  persist: { path: resolve('.wrangler/state/v3') },
  remoteBindings: false,
  envFiles: [],
});
try {
  const { DB, STORE } = proxy.env;
  assert.equal((await snapshots(STORE)).length, 0);
  if (phase === 'verify') {
    const entries = JSON.parse(await readFile(archive, 'utf8'));
    assert(Array.isArray(entries) && entries.length > 0);
    for (const [key, text] of entries) {
      assert.equal(digest(text), key);
      await STORE.put(key, text, { onlyIf: { etagDoesNotMatch: '*' } });
    }
    assert(JSON.stringify(await snapshots(STORE)) === JSON.stringify(entries), 'object archive mismatch');
  }

  for await (const line of createInterface({ input: process.stdin })) {
    const [url, headers, body, revision] = JSON.parse(line);
    assert.equal(new URL(url).origin, 'https://prod-forge.offline.workers.dev');
    const req = new Request(url, { method: body ? 'POST' : 'GET', headers, body: body || undefined });
    const res = await worker.fetch(req, {
      DB,
      STORE,
      FORGE_ADMIN_KEY: 'a'.repeat(64),
      FORGE_REVISION: revision,
    });
    console.log(JSON.stringify([res.status, await res.json()]));
  }
  if (phase === 'seed') {
    const entries = await snapshots(STORE);
    assert(entries.length > 0);
    await writeFile(archive, JSON.stringify(entries), { flag: 'wx', mode: 0o600 });
  }
} finally {
  await proxy.dispose();
}
