import assert from 'node:assert/strict';
import test from 'node:test';
import { digest, secret } from '../server/db.js';
import worker from '../server/index.js';
import { setup } from './database.js';

async function fixture(t, ctx) {
  const { env, db } = setup(t),
    blobs = new Map();
  env.STORE = {
    put: (k, v) => blobs.set(k, v),
    get: (k) => (blobs.has(k) ? { text: () => blobs.get(k) } : null),
  };
  env.FORGE_ADMIN_KEY = secret();
  const send = async (op, data, token = env.FORGE_ADMIN_KEY, extra = {}) =>
    worker.fetch(
      new Request('http://127.0.0.1/api/' + op, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra },
        body: JSON.stringify(data),
      }),
      env,
      ctx,
    );
  const admin = async (op, data) => {
    const r = await send(op, data);
    assert.equal(r.status, 200, op);
    return r.json();
  };
  const project = (await admin('project', { name: 'Demo', language: 'python' })).id;
  const binding = secret();
  await admin('orch-binding', { project, rev: 0, sha256: await digest(binding) });
  const post = (input, headers = {}, key = binding) =>
    send('orch', input, key, { 'X-Orch-Project': project, ...headers });
  const node = {
    id: crypto.randomUUID(),
    name: 'unit',
    location: 'local',
    heartbeat: Date.now(),
    status: 'idle',
    languages: ['python'],
    types: ['standard'],
    memoryMB: 512,
    inventory: { environment: secret(), segmented: true, profiles: ['standard'], dependencies: {} },
  };
  return { send, admin, node, post, project, db, env };
}
test('controller fencing, conditional sync and durable recovery of attached submissions', async (t) => {
  const pending = [],
    requests = [];
  const { admin, post, project, node } = await fixture(t, { waitUntil: (p) => pending.push(p) });
  const wake = `orch_wake_${'a'.repeat(64)}.${project}.${'b'.repeat(43)}`;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return new Response(null, { status: 204 });
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = crypto.randomUUID(),
    second = crypto.randomUUID();
  const sync = (leader) =>
    post({ op: 'sync', nodes: [{ ...node, slots: 2, hourlyMicros: 3600000, heartbeat: now }], leader, wake });
  assert.equal((await post({ op: 'sync', leader: first, wake })).status, 422);
  assert.equal(
    (
      await post({
        op: 'sync',
        leader: first,
        nodes: [node],
        wake: wake.replace(project, crypto.randomUUID()),
      })
    ).status,
    422,
  );
  const { cursor } = await (await sync(first)).json();
  assert.deepEqual(await (await post({ op: 'sync', cursor, leader: first })).json(), {
    unchanged: true,
    now,
  });
  assert.equal((await sync(second)).status, 409);
  const draft = await admin('draft', {
    project,
    problem: {
      title: 'Test',
      statement: 'Test',
      type: 'standard',
      code: 'Test',
      cases: [1, 2, 3].map((i) => ({ tier: 'official', input: String(i), expected: '4' })),
    },
  });
  const version = await admin('publish', { id: draft.id, rev: draft.rev });
  const arena = await admin('arena', { version: version.id, title: 'Test' });
  const { id: job } = await admin('submit', {
    arena: arena.id,
    language: 'python',
    files: { 'main.py': 'print(4)' },
  });
  const snapshot = await (await post({ op: 'sync', cursor, leader: first })).json();
  await Promise.all(pending);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://orch.yamiyu.com/auth/application/notify');
  assert.equal(requests[0].options.body, undefined);
  assert.deepEqual(requests[0].options.headers, { Authorization: 'Bearer ' + wake });
  assert.ok(!JSON.stringify(snapshot).includes(wake));
  const point = { job, index: 0, token: crypto.randomUUID() },
    begin = { ...point, op: 'begin', node: node.id, leader: first };
  for (const extra of [
    [{ index: 0, token: crypto.randomUUID() }],
    [{ index: 1, token: point.token }],
    [1, 2].map((index) => ({ index, token: crypto.randomUUID() })),
  ])
    assert.equal((await post({ ...begin, rev: snapshot.jobs[0].rev, extra })).status, 409);
  const a = await (await post({ ...begin, rev: snapshot.jobs[0].rev })).json();
  const b = await (await post({ ...begin, rev: a.claim.rev, index: 1, token: crypto.randomUUID() })).json();
  assert.equal(
    (await post({ ...begin, rev: b.claim.rev, index: 2, token: crypto.randomUUID() })).status,
    409,
  );
  const [unit] = (await admin('workspace', { project, includeUnits: true })).units;
  assert.equal(unit.lease.count, 2);
  assert.equal(unit.controllerOnline, true);
  assert.equal(unit.slots, 2);
  const attach = { ...point, op: 'attach', task: 'task_saved', dispatch: 'a'.repeat(32), leader: first };
  assert.equal((await post(attach)).status, 200);
  assert.equal((await post({ ...attach, task: 'task_other' })).status, 409);
  now += 21000;
  const recovered = await (await sync(second)).json();
  assert.equal(recovered.jobs[0].leases[0].task, attach.task);
  assert.equal((await post({ ...point, op: 'renew', leader: first })).status, 409);
  assert.equal((await post({ ...point, op: 'renew', leader: second })).status, 200);
  await Promise.all(pending);
  assert.equal(requests.length, 1, 'controller must not notify itself');
});
test('project binding is not a user or admin credential, no browser or legacy execution APIs', async (t) => {
  const { send, admin, post, project, node, env } = await fixture(t);
  const sync = { op: 'sync', nodes: [node] };
  for (const headers of [
    { Cookie: 'a=b' },
    { Origin: 'http://127.0.0.1' },
    { 'X-Orch-Project': crypto.randomUUID() },
  ])
    assert.equal((await post(sync, headers)).status, 403);
  assert.equal((await post(sync, {}, env.FORGE_ADMIN_KEY)).status, 403);
  assert.equal((await post({ ...sync, nodes: [node, node] })).status, 422);
  assert.equal((await post({ ...sync, command: 'other' })).status, 422);
  assert.equal((await post(sync)).status, 200);
  const member = (await admin('access', { project, name: 'member', role: 'member' })).token;
  assert.equal((await post(sync, {}, member)).status, 403);
  assert.equal(
    (await (await send('workspace', { project, includeUnits: true }, member)).json()).units,
    undefined,
  );
  assert.equal((await admin('workspace', { project, includeUnits: true })).units[0].id, node.id);
  assert.equal((await send('access', { project, name: 'obsolete', role: 'runner' })).status, 422);
  for (const op of ['claim', 'heartbeat', 'checkpoint', 'result', 'dispatch', 'cloud', 'cloudack'])
    assert.ok((await send(op, { project })).status >= 400);
  assert.deepEqual(await admin('orch-binding', { project }), { project, rev: 1, enabled: true });
  const revoke = { project, rev: 1, sha256: null };
  assert.equal((await send('orch-binding', revoke, member)).status, 403);
  assert.equal((await send('orch-binding', revoke, undefined, { Cookie: 'forge=x' })).status, 403);
  assert.equal((await send('orch-binding', { ...revoke, rev: 0 })).status, 409);
  assert.equal(
    (await send('orch-binding', { ...revoke, sha256: await digest(env.FORGE_ADMIN_KEY) })).status,
    422,
  );
  assert.deepEqual(await admin('orch-binding', revoke), { project, rev: 2, enabled: false });
  assert.deepEqual((await admin('workspace', { project, includeUnits: true })).units, []);
  assert.equal((await post(sync)).status, 403);
});
test('a rotation fences in-flight writes, with no disclosure of secrets or digests', async (t) => {
  const { admin, db, project, post, send } = await fixture(t);
  const obsolete = secret();
  await db.save(db.create('identity', project, { role: 'runner', digest: await digest(obsolete) }));
  assert.equal((await send('workspace', { project }, obsolete)).status, 403);
  db.fenceBinding(project, 1);
  const token = secret();
  const changed = await admin('orch-binding', { project, rev: 1, sha256: await digest(token) });
  assert.deepEqual(changed, { project, rev: 2, enabled: true });
  await assert.rejects(db.save(db.create('orch', project, { seen: Date.now(), nodes: [] })), { status: 409 });
  assert.equal((await post({ op: 'sync' })).status, 403);
  assert.equal((await post({ op: 'sync' }, {}, token)).status, 200);
  assert.equal((await send('workspace', { project }, token)).status, 401);
  const audit = JSON.stringify(await admin('audit', { project }));
  assert.ok(!audit.includes(token) && !audit.includes(await digest(token)));
});
test('only an active point accepts progress or a result; stale directory cannot allocate', async (t) => {
  const { admin, post, project, node } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const draft = await admin('draft', {
    project,
    problem: {
      title: 'Test',
      statement: 'Test',
      type: 'standard',
      code: 'Test',
      steps: 2,
      cases: [{ tier: 'official', input: 'secret_input', expected: '4' }],
    },
  });
  const version = await admin('publish', { id: draft.id, rev: draft.rev });
  const arena = await admin('arena', { version: version.id, title: 'Test' });
  const { id: job } = await admin('submit', {
    arena: arena.id,
    language: 'python',
    files: { 'main.py': 'print(4)' },
  });
  const sync = async () => {
    const r = await post({ op: 'sync', nodes: [{ ...node, heartbeat: now }] });
    assert.equal(r.status, 200);
    return r.json();
  };
  const snapshot = await sync();
  assert.ok(!JSON.stringify(snapshot).includes('secret_input'));
  const point = { job, index: 0, token: crypto.randomUUID() },
    begin = { ...point, op: 'begin', node: node.id, rev: snapshot.jobs[0].rev };
  now += 31000;
  assert.equal((await post(begin)).status, 409);
  await sync();
  assert.equal((await post(begin)).status, 200);
  assert.equal((await post(begin)).status, 409);
  assert.equal((await post({ ...point, op: 'renew', token: crypto.randomUUID() })).status, 409);
  const checkpoint = { ...point, op: 'progress', step: 1, state: 'test', ms: 1, memory: 1, cpu: 1 };
  assert.equal((await post(checkpoint)).status, 200);
  assert.equal((await post(checkpoint)).status, 422);
  now += 46000;
  assert.equal((await post({ ...point, op: 'renew' })).status, 409);
  const token = crypto.randomUUID(),
    rev = (await sync()).jobs[0].rev;
  assert.equal((await (await post({ ...begin, token, rev })).json()).resume.state, 'test');
  const result = {
    ...point,
    op: 'complete',
    task: 'task_demo',
    report: { status: 'ok', score: 1, ms: 3, memory: 2, cpu: 2, p95: 3, p99: 3 },
  };
  assert.equal((await post(result)).status, 409);
  assert.equal((await post({ ...result, token, task: undefined })).status, 422);
  assert.equal((await post({ ...result, token })).status, 200);
  assert.equal((await post({ ...result, token })).status, 409);
});
