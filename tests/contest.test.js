import assert from 'node:assert/strict';
import test from 'node:test';
import { arenaApi, enqueue } from '../server/arena.js';
import { runner } from '../server/scheduler.js';
import { setup } from './database.js';
import { executionView } from '../web/execution.js';

const admin = { role: 'admin', id: 'admin' };
const payload = { language: 'python', files: { 'main.py': 'print(int(input())**2)' } };
const report = { status: 'ok', score: 1, ms: 2, memory: 0, cpu: 1, p95: 2, p99: 2 };
async function fixture(t, limit = 10, points = 3) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, env } = setup(t);
  const blobs = new Map();
  env.STORE = { put: (k, v) => blobs.set(k, v), get: (k) => ({ text: () => blobs.get(k) }) };
  const api = (op, data) => arenaApi(db, admin, op, data);
  const { id: project } = await api('project', { name: 'Race', language: 'python' });
  const grant = (role, i) => api('access', { project, role, name: `${role}-${i}`, trusted: true });
  const users = await Promise.all(Array.from({ length: 12 }, (_, i) => grant('member', i)));
  const nodes = await Promise.all([0, 1, 2].map((i) => grant('runner', i)));
  const d = await api('draft', {
    project,
    problem: {
      title: 'Square',
      code: 'Square',
      type: 'standard',
      statement: 'Square an integer.',
      languages: ['python', 'cpp'],
      cases: [1, 2, 3]
        .slice(0, points)
        .map((n) => ({ tier: 'official', input: String(n), expected: String(n * n) })),
    },
  });
  const v = await api('publish', { id: d.id, rev: d.rev });
  const { id: arena } = await api('arena', { version: v.id, title: 'Race', limit });
  const submit = (i, task) => enqueue(db, users[i], { ...payload, arena }, task);
  const call = async (i, op, data, startup, pressure, warm) =>
    runner(db, await db.get('identity', nodes[i].id), op, data, true, false, startup, pressure, warm);
  const claim = (i, startup, pressure, warm) =>
    call(i, 'claim', { environment: 'fixture', profiles: ['standard'] }, startup, pressure, warm);
  const finish = (i, { job, index, token }) => call(i, 'result', { job, index, token, report });
  return { db, env, api, users, project, arena, submit, call, claim, finish, tick: (ms = 1) => (now += ms) };
}

const ticket = ({ job, index, token }) => ({ job, index, token });

async function warmWave(t, count = 2) {
  const f = await fixture(t);
  const ids = [];
  for (let i = 0; i < count; i++) {
    const files = { 'main.cpp': `int main(){return ${i};}` };
    ids.push((await enqueue(f.db, f.users[i], { arena: f.arena, language: 'cpp', files })).id);
    f.tick();
  }
  const first = [];
  for (let i = 0; i < count; i++) {
    first.push(await f.claim(i));
    f.tick();
  }
  for (const [i, task] of first.entries()) await f.finish(i, task);
  const warm = (i, header = ids[i]) => f.claim(i, undefined, undefined, header);
  return { ...f, ids, warm };
}

test('reversed polls reuse three warm builds without waiting or reusing a slot', async (t) => {
  const { warm, ids, db, project } = await warmWave(t, 3);
  for (const i of [2, 1, 0]) {
    const task = await warm(i, `${crypto.randomUUID()}:${ids[i]}`);
    assert.deepEqual([task.job, task.index], [ids[i], 1]);
  }
  const nodes = (await db.list('identity', project)).filter((n) => n.role === 'runner');
  for (const id of ids) assert.ok(!JSON.stringify(nodes).includes(id));
});

test('warm hints never jump stale turns, a retry, an unhealthy peer or a newer round', async (t) => {
  for (const reason of ['old', 'infra', 'pressure', 'ahead', 'invalid', 'other', 'self', 'environment']) {
    const { ids, db, claim, call, warm, finish, tick } = await warmWave(t);
    if (reason === 'old' || reason === 'pressure') {
      const node = await db.get('identity', (await db.get('job', ids[0])).parts[0].runner);
      if (reason === 'old') node.seen = tick(30000);
      else node.inventory.pressure = 'cpu';
      await db.save(node);
    }
    if (reason === 'infra') {
      const retry = await claim(0);
      await call(0, 'result', { ...ticket(retry), report: { ...report, status: 'infra' } });
      const j = await db.get('job', ids[0]);
      j.lastClaimedAt = j.created;
      await db.save(j);
    }
    if (reason === 'ahead') await finish(1, await warm(1));
    if (reason === 'self') {
      const j = await db.get('job', ids[1]);
      j.parts[0].runner = (await db.get('job', ids[0])).parts[0].runner;
      await db.save(j);
    }
    const hint = reason === 'invalid' ? `${ids[1]}:bad` : reason === 'other' ? crypto.randomUUID() : ids[1];
    const task =
      reason === 'environment'
        ? await call(1, 'claim', { environment: 'new', profiles: ['standard'] }, undefined, undefined, hint)
        : await warm(1, hint);
    assert.equal(task.job, ids[0], reason);
  }
});

test('warmth cannot bypass an entrant, a busy former peer or local short-lease scope', async (t) => {
  for (const reason of ['same', 'busy', 'cloud', 'legacy', 'recovering', 'slow', 'oversized']) {
    const { ids, db, tick } = await warmWave(t);
    const [first, second] = await Promise.all(ids.map((id) => db.get('job', id)));
    const node = await db.get('identity', second.parts[0].runner);
    if (reason === 'same') {
      second.owner = first.owner;
      await db.save(second);
    }
    if (reason === 'busy') {
      const extra = db.create('job', first.scope, {
        state: 'running',
        owner: 'other',
        leases: { 0: { runner: first.parts[0].runner, until: tick() + 45000 } },
        requirements: first.requirements,
        language: first.language,
        parts: {},
        total: 1,
      });
      await db.save(extra);
    }
    if (reason === 'cloud') node.location = 'cloud';
    const hint = reason === 'oversized' ? Array(5).fill(second.id).join(':') : second.id;
    const task = await runner(
      db,
      node,
      'claim',
      { environment: 'fixture', profiles: ['standard'] },
      reason !== 'legacy',
      reason === 'recovering',
      reason === 'slow' ? '4000:4100' : undefined,
      undefined,
      hint,
    );
    assert.equal(task?.job, first.id, reason);
  }
});

test('pressure yields only to enough healthy peers and never reserves a lease', async (t) => {
  const { db, submit, claim, tick, finish } = await fixture(t, 10, 2);
  await claim(1);
  await claim(2);
  const { id } = await submit(0);
  for (const reason of ['cpu', 'io', 'memory']) assert.equal(await claim(0, undefined, reason), null);
  assert.deepEqual((await db.get('job', id)).attempts, {});
  // A pressured peer isn't spare capacity for a slow-starting runner either.
  const first = await claim(1, '4000:4000');
  assert.equal(first.job, id);
  assert.equal(await claim(0, undefined, 'cpu'), null);
  const second = await claim(2);
  assert.equal(second.index, 1);
  await finish(1, first);
  await finish(2, second);
  await claim(1);
  await submit(1);
  tick(11999);
  assert.equal(await claim(0, undefined, 'io'), null);
  tick();
  assert.equal((await claim(0, undefined, 'io')).index, 0);
});

test('pressure is a local short-lease enum; invalid, missing and legacy claims clear it', async (t) => {
  const { db, claim, project, submit } = await fixture(t, 10, 1);
  await claim(0, undefined, 'cpu');
  const [row] = (await db.list('identity', project)).filter((n) => n.name === 'runner-0');
  const current = () => db.get('identity', row.id);
  assert.equal(row.inventory.pressure, 'cpu');
  await claim(0, undefined, 'cpu');
  assert.equal((await current()).rev, row.rev);
  for (const reason of [undefined, 'IO', 'memory,cpu', 'io ', '__proto__']) {
    await claim(0, undefined, 'io');
    await claim(0, undefined, reason);
    assert.equal((await current()).inventory.pressure, undefined);
  }
  const hello = { environment: 'fixture', profiles: ['standard'] };
  await runner(db, await current(), 'claim', hello, false, false, undefined, 'memory');
  assert.equal((await current()).inventory.pressure, undefined);
  await claim(1, undefined, 'io');
  await claim(2, undefined, 'memory');
  const { id } = await submit(0);
  assert.equal((await claim(0, undefined, 'cpu')).job, id);
});

test('a slow runner yields two points only when both fit; no leases or attempts are reserved', async (t) => {
  const { db, submit, claim, finish } = await fixture(t, 10, 2);
  await claim(1);
  await claim(2);
  const { id } = await submit(0);
  const slow = () => claim(0, '4200:4500');
  assert.equal(await slow(), null);
  const j = await db.get('job', id);
  assert.deepEqual([j.state, j.leases, j.attempts], ['queued', {}, {}]);
  const first = await claim(1);
  assert.equal(await slow(), null);
  const second = await claim(2);
  assert.deepEqual([first.index, second.index], [0, 1]);
  await finish(1, first);
  const other = await submit(1);
  assert.equal((await slow()).job, other.id); // one free peer cannot take both
  await finish(2, second);
});

test('two points cannot exhaust three nodes or reuse slots already counted for another job', async (t) => {
  const { submit, claim, tick } = await fixture(t, 10, 2);
  await claim(1);
  await claim(2);
  const first = await submit(0);
  tick();
  const second = await submit(1);
  assert.equal((await claim(0, '4200:4500')).job, second.id);
  assert.equal((await claim(1)).job, first.id);
  assert.equal((await claim(2)).job, first.id);
});

test('a slow or incompatible second peer cannot cover a second point', async (t) => {
  for (const slow of [true, false]) {
    const { submit, call, claim } = await fixture(t, 10, 2);
    await claim(1);
    if (slow) await claim(2, '4200:4500');
    else await call(2, 'claim', { environment: 'fixture', profiles: ['other'] });
    const { id } = await submit(0);
    assert.equal((await claim(0, '4200:4500')).job, id);
  }
});

test('dispatch distinguishes pending infra, actual retries, and repeated same-node recovery', async (t) => {
  const { db, api, users, project, arena, submit, call, claim, finish } = await fixture(t);
  const { id } = await submit(0);
  const poll = { id, poll: true };
  const view = async () => (await api('job', poll)).dispatch;
  assert.equal(await view(), undefined);
  let task = await claim(0);
  const initial = await view();
  const [n] = initial.nodes;
  assert.equal(n.active, 1);
  assert.equal(n.name, 'runner-0');
  assert.ok(!JSON.stringify(initial).includes(task.token));
  for (let attempt = 0; attempt < 2; attempt++) {
    const diagnostic = 'sandbox startup deadline exceeded' + (attempt ? ' private' : '');
    const data = { ...ticket(task), report: { ...report, status: 'infra', diagnostic } };
    await call(0, 'result', data);
    await assert.rejects(call(0, 'result', data), (e) => e.status === 409);
    const pending = await view();
    assert.equal(pending.nodes[0].startupTimeouts, 1);
    assert.doesNotMatch(JSON.stringify(pending), /private|sandbox startup/);
    assert.equal(pending.nodes[0].infraPending, 1);
    assert.equal(pending.nodes[0].active, 0);
    assert.equal(pending.handoffs[0]?.count ?? 0, attempt);
    task = await claim(0);
    assert.equal(task.index, 0);
  }
  await finish(0, task);
  await finish(0, await claim(0));
  await finish(0, await call(0, 'claim', { environment: 'different', profiles: ['standard'] }));
  const final = await view();
  assert.deepEqual(final.handoffs, [{ from: n.id, to: n.id, reason: 'infra', count: 2 }]);
  assert.equal(final.nodes[0].completed, 3);
  assert.equal(final.nodes[0].passed, 3);
  assert.equal(final.nodes[0].startupTimeouts, 1);
  assert.match(executionView({ dispatch: final }), /启动超时 1 次/);
  assert.match(executionView({ dispatch: final }), /原节点重试 · 2 次/);
  const own = await arenaApi(db, users[0], 'job', poll);
  assert.deepEqual(own.execution, { nodes: 1, mixedEnvironments: true });
  assert.doesNotMatch(JSON.stringify(own), /runner-0|different|dispatch|handoffs|startupTimeouts/);
  assert.equal((await api('job', { id })).dispatch, undefined);
  const ws = await arenaApi(db, users[0], 'workspace', { project });
  assert.deepEqual(ws.jobs[0].execution, own.execution);
  assert.ok(!JSON.stringify(ws).includes(n.id));
  const [trial] = await db.trials(project, [id]);
  assert.ok(!('handoffs' in trial || 'execution' in trial || 'startupTimeouts' in trial));
  await db.save({ ...(await db.get('arena', arena)), sharing: 'open' });
  const shared = await arenaApi(db, users[1], 'job', poll);
  assert.ok(!('execution' in shared || 'dispatch' in shared || 'handoffs' in shared || 'progress' in shared));
});

test('development details keep diagnostics but reserve node identity and environment for administrators', async (t) => {
  const { db, api, users, project, claim, call } = await fixture(t);
  const d = await api('draft', {
    project,
    problem: {
      code: 'Dev',
      title: 'Dev',
      statement: 'Square',
      type: 'standard',
      cases: [
        { tier: 'dev', input: '2', expected: '4' },
        { tier: 'official', input: '3', expected: '9' },
      ],
    },
  });
  const v = await api('publish', { id: d.id, rev: d.rev });
  const { id: arena } = await api('arena', { version: v.id, title: 'Dev' });
  const { id } = await enqueue(db, users[0], { ...payload, arena, stage: 'dev' });
  const task = await claim(0);
  await call(0, 'result', {
    ...ticket(task),
    report: { ...report, status: 'wrong', diagnostic: 'actual: 3' },
  });
  for (const poll of [true, false]) {
    const owner = await arenaApi(db, users[0], 'job', { id, poll });
    const admin = await api('job', { id, poll });
    const { runner, environment, ...visible } = admin.details[0];
    assert.ok(runner);
    assert.equal(environment, 'fixture');
    assert.equal(visible.diagnostic, 'actual: 3');
    assert.deepEqual(owner.details, [visible]);
    assert.ok(!JSON.stringify(owner).includes(runner));
  }
});

test('legacy results can identify accepted nodes without inventing lost owners or exposing markup', async (t) => {
  const { db, api, submit, claim, finish } = await fixture(t);
  const { id } = await submit(0);
  for (const i of [0, 1, 1]) await finish(i, await claim(i));
  const job = await db.get('job', id);
  delete job.execution;
  job.attempts[0] = 2;
  job.parts[0].runner = crypto.randomUUID();
  const node = await db.get('identity', job.parts[1].runner);
  node.name = '<img src=x>';
  await db.save(job, node);
  const result = await api('job', { id, poll: true, limit: 1 });
  assert.equal(result.details.length, 1);
  assert.equal(result.progress.retries, 1);
  assert.deepEqual(result.execution, { nodes: 2, mixedEnvironments: false });
  assert.deepEqual(result.dispatch.handoffs, []);
  assert.deepEqual(
    result.dispatch.nodes.map((n) => n.completed),
    [1, 2],
  );
  const html = executionView(result);
  assert.match(html, /未知节点/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.doesNotMatch(html, /<img/);
});

test('queue time freezes on first lease and is private even for shared answers', async (t) => {
  const { db, api, arena, project, users, submit, claim, finish, tick } = await fixture(t, 10, 1);
  const { id } = await submit(0);
  const poll = { id, poll: true };
  const view = async () => (await arenaApi(db, users[0], 'job', poll)).queueMs;
  tick(2500);
  assert.equal(await view(), 2500);
  tick(320);
  await claim(0);
  tick(45000);
  assert.equal(await view(), 2820);
  const retry = await claim(1);
  tick(900);
  await finish(1, retry);
  assert.equal(await view(), 2820);
  assert.equal((await api('job', poll)).queueMs, 2820);
  assert.ok(!('queueMs' in (await api('job', { id }))));
  assert.ok(!('queueMs' in (await db.trials(project, [id]))[0]));
  assert.ok(!('queueMs' in (await api('workspace', { project })).jobs[0]));
  await db.save({ ...(await db.get('arena', arena)), sharing: 'open' });
  assert.ok(!('queueMs' in (await arenaApi(db, users[1], 'job', poll))));
  const legacy = await db.get('job', id);
  delete legacy.queueMs;
  await db.save(legacy);
  assert.equal(await view(), undefined);
  const cancelled = await submit(0);
  await api('cancel', { id: cancelled.id });
  assert.equal((await api('job', { id: cancelled.id, poll: true })).queueMs, undefined);
});

test('poll reports only live leases and actual retries, not expired or infra markers', async (t) => {
  const { db, users, submit, call, claim, finish, tick } = await fixture(t);
  const { id } = await submit(0);
  const view = async () => (await arenaApi(db, users[0], 'job', { id, poll: true })).progress;
  assert.deepEqual(await view(), { inFlight: 0, retries: 0, waiting: 'offline' });
  const lost = await claim(0);
  const other = await claim(1);
  tick(25000);
  assert.deepEqual(await view(), { inFlight: 2, retries: 0, renewalDue: true });
  await call(1, 'heartbeat', ticket(other));
  tick(20000);
  assert.deepEqual(await view(), { inFlight: 1, retries: 0, overdue: 1 });
  const retry = await claim(2);
  assert.equal(retry.index, lost.index);
  await assert.rejects(finish(0, lost), { status: 409 });
  assert.deepEqual(await view(), { inFlight: 2, retries: 1, retrying: 1 });
  await call(2, 'result', { ...ticket(retry), report: { ...report, status: 'infra' } });
  assert.deepEqual(await view(), { inFlight: 1, retries: 1, infraPending: 1 });
  await finish(1, other);
  assert.deepEqual(await view(), { inFlight: 0, retries: 1, infraPending: 1, waiting: 'ready' });
  const last = await claim(0);
  assert.equal(last.index, lost.index);
  tick(45000);
  assert.equal(await claim(1), null);
  const failed = await arenaApi(db, users[0], 'job', { id, poll: true });
  assert.deepEqual([failed.failure, failed.completed, failed.progress], ['infra', 1, { retries: 2 }]);
});

test('poll honors sharing without disclosing scheduling, and skips partial blob reads', async (t) => {
  const { db, api, users, arena, submit, claim, finish } = await fixture(t);
  const { id } = await submit(0);
  const poll = { id, poll: true };
  await assert.rejects(api('job', { id, poll: 'true' }), { name: 'ZodError' });
  await assert.rejects(arenaApi(db, users[1], 'job', poll), { status: 403 });
  await db.save({ ...(await db.get('arena', arena)), sharing: 'open' });
  assert(!('progress' in (await arenaApi(db, users[1], 'job', poll))));
  await assert.rejects(arenaApi(db, { ...users[1], role: 'guest' }, 'job', poll), { status: 403 });
  await finish(0, await claim(0));
  const reads = t.mock.method(db, 'read');
  const partial = await api('job', poll);
  assert.equal(partial.completed, 1);
  assert.equal(partial.progress.waiting, 'ready');
  assert(!('details' in partial || 'next' in partial));
  assert.equal(reads.mock.callCount(), 0);
  const normal = await api('job', { id });
  assert(!('progress' in normal));
  assert.equal(normal.details.length, 1);
  assert.equal(reads.mock.callCount(), 1);
  await finish(0, await claim(0));
  await api('cancel', { id });
  const terminal = await api('job', { ...poll, limit: 1 });
  assert.deepEqual(terminal.progress, { retries: 0 });
  assert.equal(terminal.next, 1);
  assert.deepEqual(terminal.details, normal.details);
  assert(!('details' in (await arenaApi(db, users[0], 'job', poll))));
});

test('a simultaneous submission burst charges each entrant once without lost writes', async (t) => {
  const { db, users, arena, submit, project, api } = await fixture(t, 1);
  db.audit(admin, 'submit');
  const results = await Promise.allSettled(users.map((_, i) => submit(i)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, users.length);
  const a = await db.get('arena', arena);
  assert.deepEqual(a.counts, Object.fromEntries(users.map((u) => [u.id, 1])));
  assert.equal(a.rev, users.length + 1);
  assert.equal((await db.list('job', project)).length, users.length);
  assert.equal(db.sql("SELECT count(*) AS n FROM audit WHERE operation='submit'").first().n, users.length);
  assert.equal((await api('board', { id: arena })).rows.length, 0);
});

test('last slots are atomic for one entrant; rejected writes leave no jobs or audit entries', async (t) => {
  const { db, submit, users, project, arena } = await fixture(t, 2);
  db.audit(users[0], 'submit');
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => submit(0)));
  const errors = results.filter((r) => r.status === 'rejected');
  assert.deepEqual(
    errors.map((r) => r.reason.status),
    Array(6).fill(429),
  );
  assert.equal((await db.get('arena', arena)).counts[users[0].id], 2);
  assert.equal((await db.list('job', project)).length, 2);
  assert.equal(db.sql("SELECT count(*) AS n FROM audit WHERE operation='submit'").first().n, 2);
});

test('freeze or deadline during blob upload fences admission, as does a stale research task', async (t) => {
  const { db, api, project, arena, env, tick, submit } = await fixture(t);
  const task = await db.save(db.create('task', project, { jobs: [] }));
  await db.save({ ...task, state: 'cancelled' });
  await assert.rejects(submit(0, task), { status: 409 });
  const a = await db.get('arena', arena);
  a.end = tick() + 10;
  await db.save(a);
  const put = env.STORE.put;
  env.STORE.put = (...args) => {
    tick(10);
    return put(...args);
  };
  await assert.rejects(submit(1), { status: 409 });
  delete a.end;
  await db.save(a);
  env.STORE.put = async (...args) => {
    await api('freeze', { id: arena });
    return put(...args);
  };
  await assert.rejects(submit(2), { status: 409 });
  assert.deepEqual((await db.get('arena', arena)).counts, {});
  assert.deepEqual(await db.list('job', project), []);
});

test('a lost batch acknowledgement is not retried or reclassified as a quota failure', async (t) => {
  const { db, env, project, submit, arena, users } = await fixture(t, 1);
  const batch = env.DB.batch;
  const send = t.mock.method(env.DB, 'batch', (rows) => {
    batch(rows);
    throw new Error('acknowledgement lost');
  });
  await assert.rejects(submit(0), /acknowledgement lost/);
  assert.equal(send.mock.callCount(), 1);
  assert.equal((await db.list('job', project)).length, 1);
  assert.equal((await db.get('arena', arena)).counts[users[0].id], 1);
});

test('ties within the same millisecond have a stable order independent of insert order', async (t) => {
  const { db, api, project, arena } = await fixture(t);
  const ids = Array.from({ length: 5 }, () => crypto.randomUUID()).sort();
  const rows = ids.map((id) =>
    db.create('job', project, { arena, stage: 'official', state: 'done', scores: { score: 1 } }, id),
  );
  await db.save(...rows.reverse());
  const board = await api('board', { id: arena });
  assert.deepEqual(
    board.rows.map((row) => row.id),
    ids,
  );
  assert.deepEqual(board.ranks.score, ids);
});

test('three racing nodes share entrants, not submissions; a late result cannot replace a takeover', async (t) => {
  const { db, api, arena, submit, users, claim, finish, tick } = await fixture(t);
  const jobs = [];
  for (const i of [0, 0, 1, 2]) {
    jobs.push(await submit(i));
    tick();
  }
  const wave = await Promise.all([0, 1, 2].map(claim));
  assert.deepEqual(new Set(wave.map((w) => w.job)), new Set([jobs[0].id, jobs[2].id, jobs[3].id]));
  assert.ok(wave.every((w) => w.index === 0));
  const lost = wave[2];
  await Promise.all([0, 1].map((i) => finish(i, wave[i])));
  tick(45000);
  const seen = new Set();
  for (let i = 0; i < 10; i++) {
    const task = await claim(i % 2);
    seen.add(`${task.job}:${task.index}`);
    await finish(i % 2, task);
    tick();
  }
  assert.equal(seen.size, 10);
  await assert.rejects(finish(2, lost), { status: 409 });
  assert.equal((await db.get('job', lost.job)).parts[0].retries, 1);
  const board = await api('board', { id: arena });
  assert.deepEqual(
    board.ranks.score,
    jobs.map((j) => j.id),
  );
  assert.ok(board.rows.every((row) => row.scores.score === 1));
  await assert.rejects(arenaApi(db, users[1], 'job', { id: jobs[0].id }), { status: 403 });
  assert.ok(!('lastClaimedAt' in (await api('job', { id: jobs[0].id }))));
});

for (const points of [1, 3])
  test(`one node rotates backlogged entrants in FIFO order (${points} points)`, async (t) => {
    const { submit, claim, finish, tick, api } = await fixture(t, 10, points);
    const jobs = [];
    for (const i of [0, 0, 1, 2]) {
      jobs.push(await submit(i));
      tick();
    }
    for (const j of points === 1 ? [0, 2, 3, 1] : [0, 2, 3, 0, 2, 3]) {
      const task = await claim(0);
      assert.equal(task.job, jobs[j].id);
      assert.ok(!('queueTurn' in (await api('job', { id: jobs[1].id }))));
      await finish(0, task);
      tick();
    }
  });
