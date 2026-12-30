import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './database.js';
import { arenaApi } from '../server/arena.js';
import { fleet } from '../server/units.js';
import { simulate, unit } from './orch-fixture.js';

const admin = { role: 'admin', id: 'admin' };
const hello = { environment: 'fixture', profiles: ['standard'], segmented: true };
async function fixture(t) {
  const { db } = setup(t);
  const [home, peer, other, open] = [false, false, false, true].map((p) =>
    db.create('project', 'root', { public: p, language: 'python' }),
  );
  const node = db.create('fixtureUnit', home.id, {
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
    simulate(db, await db.get('fixtureUnit', node.id), op, input);
  const config = { id: node.id, project: home.id, paused: false, revision: 0, sharedProjects: [peer.id] };
  return { db, node, config, home, peer, other, open, add, call };
}

const report = { status: 'ok', score: 1, ms: 2, memory: 0, cpu: 1, p95: 2, p99: 2 };
const ticket = ({ job, index, token }) => ({ job, index, token });
async function pool(db, node, size) {
  const { id, rev, kind, scope, created, ...settings } = node;
  const peers = Array.from({ length: size - 1 }, (_, i) =>
    db.create('fixtureUnit', scope, { ...settings, digest: `fixture-${i}` }),
  );
  await db.save(...peers);
  return [node, ...peers].map(
    (n) =>
      async (op = 'claim', input = hello, fast = false, recovering = false, startup, pressure) =>
        simulate(db, await db.get('fixtureUnit', n.id), op, input, fast, recovering, startup, pressure),
  );
}

test('recovering LAN unitId prefers fresh quick cases, never bypasses retries or the attempt cap', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, node, home, add } = await fixture(t);
  const [first, second] = await pool(db, node, 2);
  const previous = await add(home, 'local', 4, 155000);
  for (let i = 0; i < 4; i++) {
    const task = await first();
    if (i < 2) {
      now += 30000;
      await first('heartbeat', ticket(task));
      now += 30000;
    } else now += 1000;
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

test('startup telemetry is optional, bounded, aggregated and cleared on the next claim', async (t) => {
  const { db, node, home, add } = await fixture(t);
  const [first, peer] = await pool(db, node, 2);
  const claim = (hint) => first('claim', hello, true, false, hint);
  const seen = async () => (await db.get('fixtureUnit', node.id)).inventory.startup;
  await claim('4000:8000:0');
  assert.deepEqual(await seen(), { count: 3, averageMs: 4000, delayed: true });
  const rev = (await db.get('fixtureUnit', node.id)).rev;
  await claim('4000:8000:0');
  assert.equal((await db.get('fixtureUnit', node.id)).rev, rev);
  for (const hint of [undefined, '', '8001:7000', '4000:4000:1:2', '1.2', '01', '-1', '5:', '5, 1']) {
    await claim('8000');
    assert.deepEqual(await seen(), { count: 1, averageMs: 8000, delayed: false });
    await claim(hint);
    assert.equal(await seen(), undefined);
  }
  await peer();
  const job = await add(home);
  assert.equal((await claim('8000:3999:3999')).job, job.id);
});

test('slow starts yield at most one point per idle peer, without consuming a retry or parallel slot', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, node, home, add } = await fixture(t);
  const [first, peer] = await pool(db, node, 2);
  const slow = () => first('claim', hello, true, false, '4000:4001');
  await peer();
  const a = await add(home);
  assert.equal(await slow(), null);
  assert.deepEqual((await db.get('job', a.id)).attempts, {});
  now++;
  const b = await add(home);
  const extra = await slow();
  assert.equal(extra?.job, b.id);
  const normal = await peer();
  assert.equal(normal.job, a.id);
  await first('result', { ...ticket(extra), report });
  await peer('result', { ...ticket(normal), report: { ...report, status: 'infra' } });
  const retry = await slow();
  assert.equal(retry.job, a.id);
  await first('result', { ...ticket(retry), report });
  const multi = await add(home, 'local', 2);
  assert.equal((await slow()).job, multi.id);
  assert.equal((await peer()).index, 1);
});

test('startup preference has a deadline and requires a compatible, idle, healthy local peer', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, node, home, add } = await fixture(t);
  const [first, peer] = await pool(db, node, 2);
  const slow = () => first('claim', hello, true, false, '5100:4700');
  async function run(policy = 'local', delay = 0) {
    const job = await add(home, policy);
    if (delay) {
      now += delay - 1;
      assert.equal(await slow(), null);
      now++;
    }
    const task = await slow();
    assert.equal(task?.job, job.id);
    await first('result', { ...ticket(task), report });
  }
  await run();
  await peer('claim', { ...hello, profiles: ['other'] });
  await run();
  await peer('claim', hello, true, true);
  await run();
  await peer('claim', hello, true, false, '8000:8000');
  await run();
  await peer();
  await run('dedicated');
  await run('local', 12000);
  await add(home);
  assert.ok(await peer());
  await run();
});

test('host pressure cannot block pinned jobs or a retry, even with a spare peer', async (t) => {
  const { db, node, home, add } = await fixture(t);
  const [first, peer, spare] = await pool(db, node, 3);
  const pressured = () => first('claim', hello, true, false, undefined, 'memory');
  await spare();
  await pressured();
  const pinned = await add(home, 'dedicated');
  const own = await pressured();
  assert.equal(own.job, pinned.id);
  await first('result', { ...ticket(own), report });
  const next = await add(home);
  const task = await peer();
  await peer('result', { ...ticket(task), report: { ...report, status: 'infra' } });
  assert.equal((await pressured()).job, next.id);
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

test('infrastructure failures yield to a compatible peer but never block a dedicated unitId', async (t) => {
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
