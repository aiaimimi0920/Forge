import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './database.js';
import { arenaApi } from '../server/arena.js';
import { dispatch, fleet } from '../server/fleet.js';
import { runner } from '../server/scheduler.js';

const admin = { role: 'admin', id: 'admin' };
const hello = { environment: 'fixture', profiles: ['standard'], segmented: true };
async function fixture(t) {
  const { db } = setup(t);
  const [home, peer, other, open] = [false, false, false, true].map((p) =>
    db.create('project', 'root', { public: p, language: 'python' }),
  );
  const node = db.create('identity', home.id, {
    role: 'runner',
    location: 'local',
    trusted: true,
    languages: ['python'],
    profiles: ['standard'],
    types: ['standard'],
    memoryMB: 512,
    digest: 'private-test',
  });
  await db.save(home, peer, other, open, node);
  const blobs = new Map();
  db.put = async (obj) => {
    const key = crypto.randomUUID();
    blobs.set(key, structuredClone(obj));
    return key;
  };
  db.read = async (id) => structuredClone(blobs.get(id));
  const add = async (project, policy = 'local', count = 1, timeMs = 3000) => {
    const d = await arenaApi(db, admin, 'draft', {
      project: project.id,
      problem: {
        title: 'fixture',
        code: 'Test',
        statement: 'square',
        type: 'standard',
        timeMs,
        policy,
        ...(policy === 'dedicated' ? { node: node.id } : {}),
        cases: Array.from({ length: count }, (_, i) => ({
          tier: 'official',
          input: String(i + 3),
          expected: String((i + 3) ** 2),
        })),
      },
    });
    const v = await arenaApi(db, admin, 'publish', { id: d.id, rev: d.rev });
    const a = await arenaApi(db, admin, 'arena', { version: v.id, title: 'fixture' });
    return arenaApi(db, admin, 'submit', {
      arena: a.id,
      language: 'python',
      files: { 'main.py': 'print(9)' },
    });
  };
  const call = async (op = 'claim', input = hello) =>
    runner(db, await db.get('identity', node.id), op, input);
  const config = { id: node.id, project: home.id, paused: false, revision: 0, sharedProjects: [peer.id] };
  return { db, node, config, home, peer, other, open, add, call };
}

const report = { status: 'ok', score: 1, ms: 2, memory: 0, cpu: 1, p95: 2, p99: 2 };
const ticket = ({ job, index, token }) => ({ job, index, token });
async function pool(db, node, size) {
  const { id, rev, kind, scope, created, ...settings } = node;
  const peers = Array.from({ length: size - 1 }, (_, i) =>
    db.create('identity', scope, { ...settings, digest: `fixture-${i}` }),
  );
  await db.save(...peers);
  return [node, ...peers].map(
    (n) =>
      async (op = 'claim', input = hello, fast = false, recovering = false) =>
        runner(db, await db.get('identity', n.id), op, input, fast, recovering),
  );
}

test('recovering LAN runner prefers fresh quick cases, never bypasses retries or the attempt cap', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, node, home, add } = await fixture(t);
  const [first, second] = await pool(db, node, 2);
  const previous = await add(home, 'local', 4, 155000);
  for (let i = 0; i < 4; i++) {
    const task = await first();
    now += i < 2 ? 60000 : 1000;
    await first('result', { ...ticket(task), report });
  }
  const job = await arenaApi(db, admin, 'submit', {
    arena: previous.arena,
    language: 'python',
    files: { 'main.py': 'print(9)' },
  });
  const recovering = () => first('claim', hello, true, true);
  const quick = await recovering();
  assert.equal(quick.index, 2);
  assert.equal(quick.leaseSeconds, 45);
  assert.equal(await recovering(), null);
  const normal = await second();
  assert.equal(normal.index, 0);
  await first('result', { ...ticket(quick), report });
  // The other slot is busy. After one successful probe, don't hold up the long case.
  const followup = await recovering();
  assert.equal(followup.index, 1);
  await first('result', { ...ticket(followup), report });
  await second('result', { ...ticket(normal), report: { ...report, status: 'infra' } });
  for (let attempt = 2; attempt <= 3; attempt++) {
    const retry = await recovering();
    assert.equal(retry.index, 0);
    now += 57000;
  }
  assert.equal(await recovering(), null);
  assert.equal((await db.get('job', job.id)).failure, 'infra');
});

test('only idle healthy alternatives get a bounded head start; the link hint clears immediately', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, node, home, add } = await fixture(t);
  const [first, peer] = await pool(db, node, 2);
  const recovering = () => first('claim', hello, true, true);
  const hint = async () => (await fleet(db, home.id)).find((n) => n.id === node.id).inventory.recovering;
  await peer();
  await recovering();
  assert.equal(await hint(), true);
  await first('claim', hello, true);
  assert.equal(await hint(), undefined);
  const job = await add(home, 'local', 1, 155000);
  assert.equal(await recovering(), null);
  now += 11999;
  assert.equal(await recovering(), null);
  now++;
  const fallback = await recovering();
  assert.equal(fallback.job, job.id);
  await first('result', { ...ticket(fallback), report });
  const pinned = await add(home, 'dedicated', 1, 155000);
  const own = await recovering();
  assert.equal(own.job, pinned.id);
  await first('result', { ...ticket(own), report });
  await peer('claim', hello, true, true);
  const last = await add(home, 'local', 2, 155000);
  assert.equal((await recovering()).job, last.id);
  assert.equal((await peer('claim', hello, true, true)).index, 1);
});

test('historic hints do not cross owner, project, stage, language or version', async (t) => {
  const { db, node, home, other, add } = await fixture(t);
  const [first] = await pool(db, node, 2);
  const job = await add(home, 'local', 2, 155000);
  for (const change of [
    { owner: 'different' },
    { scope: other.id },
    { stage: 'dev' },
    { language: 'cpp' },
    { version: 'different' },
  ]) {
    const previous = db.create('job', change.scope || home.id, {
      version: job.version,
      stage: job.stage,
      owner: job.owner,
      language: job.language,
      state: 'done',
      parts: { 1: report },
      ...change,
    });
    await db.save(previous);
  }
  assert.equal((await first('claim', hello, true, true)).index, 0);
});

test('a link hint alone cannot enable LAN behavior on a legacy or cloud runner', async (t) => {
  const { db, node, home } = await fixture(t);
  const [first] = await pool(db, node, 2);
  await first('claim', hello, false, true);
  const legacy = await db.get('identity', node.id);
  assert.equal(legacy.inventory.recovering, undefined);
  legacy.location = 'cloud';
  legacy.seen = 0;
  await db.save(legacy);
  await first('claim', hello, true, true);
  assert.equal((await fleet(db, home.id)).find((n) => n.id === node.id).inventory.recovering, undefined);
});

test('four simultaneous runners drain 24 cases without client retries or duplicated work', async (t) => {
  const { db, node, home, add } = await fixture(t);
  const callers = await pool(db, node, 4);
  const job = await add(home, 'local', 24);
  const read = t.mock.method(db, 'read');
  const put = t.mock.method(db, 'put');
  const seen = new Set();
  for (let round = 0; round < 6; round++) {
    const tasks = await Promise.all(callers.map((call) => call()));
    for (const task of tasks) {
      assert.equal(task.job, job.id);
      assert.equal(task.test.input, String(task.index + 3));
      assert(!('cases' in task.problem));
      assert(!seen.has(task.index));
      seen.add(task.index);
    }
    await Promise.all(callers.map((call, i) => call('result', { ...ticket(tasks[i]), report })));
  }
  const done = await db.get('job', job.id);
  assert.equal(done.state, 'done');
  assert.equal(seen.size, 24);
  assert.deepEqual(Object.values(done.attempts), Array(24).fill(1));
  assert.equal(read.mock.callCount(), 49); // problem and source per claim, plus the final summary
  assert.equal(put.mock.callCount(), 24);
});

test('short leases renew, expire and transfer once; the old owner cannot report or renew', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, node, home, peer, add, config } = await fixture(t);
  const [first, second] = await pool(db, node, 2);
  await dispatch(db, admin, config);
  const job = await add(home);
  const task = await first('claim', hello, true);
  assert.equal(task.leaseSeconds, 45);
  const key = ticket(task);
  now += 10000;
  assert.equal((await first('heartbeat', key)).until, now + 45000);
  now += 36000;
  assert.equal(await second(), null);
  const view = (project) => arenaApi(db, admin, 'workspace', { project: project.id, includeRunners: true });
  const ws = await view(home);
  const owner = ws.runners.find((n) => n.id === node.id);
  assert.deepEqual(owner.lease, { job: job.id, index: 0, remainingSeconds: 9, duration: 45 });
  assert(!JSON.stringify(ws).includes(key.token));
  const shared = (await view(peer)).runners[0];
  assert.equal(shared.busy, true);
  assert(!('lease' in shared));
  assert(!JSON.stringify(shared).includes(job.id));
  now += 9000;
  const replacement = await second();
  assert.equal(replacement.job, task.job);
  assert.equal(replacement.index, task.index);
  assert.notEqual(replacement.token, key.token);
  assert(!('leaseSeconds' in replacement));
  assert.equal((await second('heartbeat', ticket(replacement))).until, now + 90000);
  await assert.rejects(first('heartbeat', key), { status: 409 });
  await assert.rejects(first('checkpoint', { ...key, step: 1, state: '', ms: 0, cpu: 0, memory: 0 }), {
    status: 409,
  });
  await assert.rejects(first('result', { ...key, report }), { status: 409 });
  now += 1250;
  const answer = { ...ticket(replacement), report };
  assert.equal((await second('result', answer)).state, 'done');
  await assert.rejects(second('result', answer), { status: 409 });
  const done = await view(home);
  assert.deepEqual(done.runners.find((n) => n.id !== node.id).recent, {
    completed: 1,
    passed: 1,
    averageMs: 1250,
    retries: 1,
  });
  assert.equal((await view(peer)).runners[0].recent.completed, 0);
});

test('recent history excludes older jobs and does not invent timings or retries for legacy reports', async (t) => {
  const { db, node, home } = await fixture(t);
  const jobs = Array.from({ length: 21 }, (_, i) => {
    const job = db.create('job', home.id, {
      state: 'done',
      parts: { 0: { runner: node.id, status: 'ok', ...(i === 0 ? { turnaroundMs: 1234, retries: 1 } : {}) } },
    });
    job.created += i;
    return job;
  });
  await db.save(...jobs);
  const ws = await arenaApi(db, admin, 'workspace', { project: home.id, includeRunners: true });
  assert.deepEqual(ws.runners[0].recent, { completed: 20, passed: 20, averageMs: null, retries: null });
});

test('a slow object write cannot commit a result after lease expiry', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, home, call, add } = await fixture(t);
  const j = await add(home);
  const task = await call();
  const put = db.put;
  db.put = async (data) => {
    now += 90001;
    return put(data);
  };
  await assert.rejects(call('result', { ...ticket(task), report }), { status: 409 });
  assert.deepEqual((await db.get('job', j.id)).parts, {});
});

test('infrastructure failures yield to a compatible peer but never block a dedicated runner', async (t) => {
  const { db, node, home, add } = await fixture(t);
  const [first, peer] = await pool(db, node, 2);
  assert.equal(await peer(), null);
  const j = await add(home);
  const bad = ticket(await first());
  const failure = { ...report, status: 'infra', score: 0 };
  assert.deepEqual(await first('result', { ...bad, report: failure }), { retry: true });
  assert(!JSON.stringify((await db.get('job', j.id)).leases).includes(bad.token));
  await assert.rejects(first('heartbeat', bad), { status: 409 });
  assert.equal(await first(), null);
  const next = await peer();
  assert.equal(next.job, j.id);
  assert.equal((await peer('result', { ...ticket(next), report })).state, 'done');
  const pinned = await add(home, 'dedicated');
  const only = await first();
  await first('result', { ...ticket(only), report: failure });
  assert.equal((await first()).job, pinned.id);
});

test('a silent peer cannot block reassignment indefinitely', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, node, home, add } = await fixture(t);
  const [first, peer] = await pool(db, node, 2);
  const j = await add(home);
  await first('claim', hello, true);
  now += 40000;
  assert.equal(await peer(), null);
  now += 5000;
  assert.equal(await first(), null);
  now += 12000;
  assert.equal((await first()).job, j.id);
});

test('only administrators explicitly share trusted local runners between private projects', async (t) => {
  const { db, config, home, peer, open, node } = await fixture(t);
  for (const role of ['runner', 'author', 'viewer'])
    await assert.rejects(dispatch(db, { role }, config), { status: 403 });
  for (const sharedProjects of [[open.id], [home.id], [peer.id, peer.id]])
    await assert.rejects(dispatch(db, admin, { ...config, sharedProjects }), { status: 422 });
  await assert.rejects(dispatch(db, admin, { ...config, project: peer.id }), { status: 403 });
  for (const change of [{ location: 'cloud' }, { trusted: false }, { revoked: true }, { role: 'member' }]) {
    const bad = db.create('identity', home.id, {
      role: 'runner',
      location: 'local',
      trusted: true,
      ...change,
    });
    await db.save(bad);
    await assert.rejects(dispatch(db, admin, { ...config, id: bad.id }), { status: 403 });
  }
  assert.deepEqual(await fleet(db, peer.id), []);
  await dispatch(db, admin, config);
  await assert.rejects(dispatch(db, admin, config), { status: 409 });
  const ordinary = await arenaApi(db, admin, 'workspace', { project: peer.id });
  assert(!('runners' in ordinary));
  const ws = await arenaApi(db, admin, 'workspace', { project: peer.id, includeRunners: true });
  assert.equal(ws.runners[0].id, node.id);
  assert.equal(ws.runners[0].status, 'offline');
  assert.equal(ws.people.length, 0);
  assert(!JSON.stringify(ws).includes('private-test'));
  const member = await arenaApi(db, { role: 'member', id: 'm', scope: peer.id }, 'workspace', {
    project: peer.id,
    includeRunners: true,
  });
  assert(!('runners' in member));
});

test('one slot across projects; drain allows renew and result, never a second claim', async (t) => {
  const { db, config, call, home, peer, other, add, node } = await fixture(t);
  await add(other);
  await assert.rejects(add(peer, 'dedicated'), { status: 422 });
  const shared = await add(peer);
  assert.equal(await call(), null);
  await dispatch(db, admin, config);
  const task = await call();
  assert.equal(task.job, shared.id);
  const lease = { job: task.job, index: task.index, token: task.token };
  const own = await add(home);
  assert.equal(await call(), null);
  for (const project of [home, peer]) assert.equal((await fleet(db, project.id))[0].status, 'busy');
  await dispatch(db, admin, { ...config, paused: true, revision: 1 });
  await assert.rejects(dispatch(db, admin, { ...config, sharedProjects: [], revision: 2 }), { status: 409 });
  await call('heartbeat', lease);
  await call('result', {
    ...lease,
    report: { status: 'ok', score: 1, ms: 2, memory: 0, cpu: 1, p95: 2, p99: 2 },
  });
  assert.equal((await db.get('job', task.job)).parts[0].runner, node.id);
  const hidden = await arenaApi(db, admin, 'workspace', { project: home.id, includeRunners: true });
  assert.equal(hidden.runners[0].recent.completed, 0);
  assert.equal((await fleet(db, peer.id))[0].status, 'paused');
  assert.equal(await call(), null);
  const stale = await db.get('identity', node.id);
  await dispatch(db, admin, { ...config, sharedProjects: [], revision: 2 });
  assert.deepEqual(await fleet(db, peer.id), []);
  await assert.rejects(db.save(stale), { status: 409 });
  assert.equal((await call()).job, own.id);
});

test('withdrawal fences an in-flight cross-project claim and prevents later access', async (t) => {
  const { db, config, call, peer, add, node } = await fixture(t);
  await dispatch(db, admin, config);
  const j = await add(peer, 'dedicated');
  const stale = await db.get('identity', node.id);
  await dispatch(db, admin, { ...config, sharedProjects: [], revision: 1 });
  await assert.rejects(runner(db, stale, 'claim', hello), { status: 409 });
  assert.equal((await db.get('job', j.id)).state, 'queued');
  assert.equal(await call(), null);
});
