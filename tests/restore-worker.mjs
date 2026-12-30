import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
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

  const path = resolve(root, 'receipt.json');
  const env = { DB, STORE, FORGE_ADMIN_KEY: 'a'.repeat(64) };
  async function call(op, data, status = 200) {
    const res = await worker.fetch(
      new Request('https://forge.offline.invalid/api/' + op, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + env.FORGE_ADMIN_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }),
      env,
    );
    assert.equal(res.status, status, op);
    return res.json();
  }
  if (phase === 'seed') {
    const project = (await call('project', { name: 'restore', language: 'python' })).id;
    const draft = await call('draft', {
      project,
      problem: {
        title: 'Double',
        code: 'F002',
        statement: 'Double',
        type: 'standard',
        cases: [{ tier: 'official', input: '3', expected: '6' }],
      },
    });
    const version = await call('publish', { id: draft.id, rev: draft.rev });
    const arena = (await call('arena', { title: 'fixture', version: version.id })).id;
    const job = await call('submit', { arena, language: 'python', files: { 'main.py': 'print(6)' } });
    const { store } = await import('../server/db.js');
    const db = store(env);
    const { unit, simulate } = await import('./orch-fixture.js');
    const n = await unit(db, project, 'Test'),
      t = await simulate(db, n, 'claim', { environment: 'fixture', profiles: ['standard'] });
    assert.equal(t.job, job.id);
    await simulate(db, n, 'result', {
      job: t.job,
      index: t.index,
      token: t.token,
      report: { status: 'ok', score: 1, cpu: 1, memory: 1, p95: 1, p99: 1, ms: 1 },
    });
    const requests = [
      ['edit', { id: draft.id }],
      ['job', { id: job.id }],
      ['board', { id: arena }],
      ['source', { id: job.id }],
    ];
    const proof = [];
    for (const [op, input] of requests) proof.push([op, input, await call(op, input)]);
    await writeFile(path, JSON.stringify(proof), { flag: 'wx', mode: 0o600 });
  } else {
    const proof = JSON.parse(await readFile(path, 'utf8'));
    if (phase === 'missing') await call('edit', proof[0][1], 503);
    else for (const [op, input, result] of proof) assert.deepEqual(await call(op, input), result);
  }
  if (phase === 'seed') {
    const entries = await snapshots(STORE);
    assert(entries.length > 0);
    await writeFile(archive, JSON.stringify(entries), { flag: 'wx', mode: 0o600 });
  }
} finally {
  await proxy.dispose();
}
