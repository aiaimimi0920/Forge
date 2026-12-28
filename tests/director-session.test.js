import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './database.js';
import { arenaApi } from '../server/arena.js';
import { research } from '../server/research.js';
import { runner } from '../server/scheduler.js';
import { watchWindow } from '../server/research-watch.js';
import { supervise } from '../tools/director-session.js';
import { drive } from '../tools/director.js';
import { researchTable, statusView } from '../web/research-status.js';

async function fixture(t, problem = {}) {
  let now = 1800000000000;
  t.mock.method(Date, 'now', () => now);
  const { db, env } = setup(t),
    objects = new Map();
  env.STORE = { put: (k, v) => objects.set(k, v), get: (k) => ({ text: () => objects.get(k) }) };
  const admin = { role: 'admin', id: 'admin' };
  const api = (op, data) => arenaApi(db, admin, op, data);
  const { id: project } = await api('project', { name: 'director sessions', language: 'python' });
  const grant = (role) => api('access', { role, project, name: role });
  const user = await grant('director'),
    peer = await grant('director'),
    agent = await grant('agent');
  const draft = await api('draft', {
    project,
    problem: {
      title: 'check',
      code: 'CHECK',
      type: 'standard',
      statement: 'secret-statement',
      cases: [{ tier: 'official', input: '1', expected: '1' }],
      ...problem,
    },
  });
  const version = (await api('publish', { id: draft.id, rev: draft.rev })).id;
  const arena = (await api('arena', { version, title: 'check' })).id;
  const { id } = await research(db, admin, 'research', {
    arena,
    strategy: 'agent',
    language: 'python',
    agents: [{ id: agent.id, model: 'auto', strategy: 'secret-strategy' }],
    minutes: 30,
    limit: 4,
    tokens: 400,
    callTokens: 100,
    micros: 40,
    callMicros: 10,
  });
  const call = (op, data, actor = user) => research(db, actor, op, data);
  const control = (op) => call(op, { id }, admin);
  const status = () => control('researchstatus');
  const read = () => db.get('task', id);
  const view = async () => (await api('workspace', { project })).tasks[0];
  const session = (run, action = 'start', actor) => call('directorsession', { id, run, action }, actor);
  const tick = (run, extra = {}) => call('tick', { id, run, ...extra });
  return {
    id,
    db,
    api,
    project,
    call,
    control,
    user,
    peer,
    agent,
    session,
    tick,
    status,
    read,
    view,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('a single live owner, no legacy bypass and no private session data in the admin view', async (t) => {
  const f = await fixture(t),
    run = crypto.randomUUID();
  for (const actor of [f.agent, { ...f.user, scope: crypto.randomUUID() }])
    await assert.rejects(f.session(run, 'start', actor), { status: 403 });
  await assert.rejects(f.call('researchstatus', { id: f.id }), { status: 403 });
  assert.equal((await f.status()).director, undefined);
  const race = await Promise.allSettled([f.session(run), f.session(run)]);
  assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(race.find((x) => x.status === 'rejected').reason.status, 409);
  await assert.rejects(f.session(crypto.randomUUID()), { status: 409 });
  await assert.rejects(f.session(run, 'beat', f.peer), { status: 409 });
  await assert.rejects(f.call('tick', { id: f.id, run }, f.peer), { status: 409 });
  await assert.rejects(f.tick(), { status: 409 });
  assert.deepEqual((await f.control('researchcheck')).issues, ['已有在线 director，请勿重复启动']);
  const { rev, model } = await f.tick(run, { prepare: true });
  f.advance(15000);
  await f.session(run, 'beat');
  assert.equal((await f.read()).rev, rev);
  const turn = await f.tick(run, { ready: { rev, model } });
  assert.equal(turn.state, 'generate');
  const report = await f.status(),
    task = await f.view();
  assert.deepEqual(report.director, { status: 'online', seen: Date.now() });
  assert.deepEqual(task.director, report.director);
  for (const value of [turn.token, run, f.user.id, 'secret-statement', 'secret-strategy'])
    assert(!JSON.stringify(report).includes(value));
  assert(!JSON.stringify(task).includes(run));
  assert.equal(report.phase, 'inflight');
});

test('stale takeover fences old heartbeats, releases, ticks and prepared plans', async (t) => {
  const f = await fixture(t),
    a = crypto.randomUUID(),
    b = crypto.randomUUID();
  await f.session(a);
  const { rev, model } = await f.tick(a, { prepare: true });
  f.advance(59999);
  assert.deepEqual((await f.view()).alerts, []);
  await assert.rejects(f.session(b), { status: 409 });
  f.advance(1);
  assert.equal((await f.status()).director.status, 'stale');
  assert.deepEqual((await f.view()).alerts, ['stale']);
  assert.match(statusView(await f.status()), new RegExp(`node tools/director.js ${f.id} --check`));
  await assert.rejects(f.session(a, 'beat'), { status: 409 });
  await assert.rejects(f.session(a), { status: 409 });
  await f.session(b);
  assert.deepEqual((await f.status()).alerts, []);
  assert.doesNotMatch(statusView(await f.status()), /tools\/director/);
  await assert.rejects(f.session(a, 'release'), { status: 409 });
  await assert.rejects(f.tick(a), { status: 409 });
  await assert.rejects(f.tick(b, { ready: { rev, model } }), { status: 409 });
  await f.control('pause');
  await f.control('resume');
  await assert.rejects(f.tick(b), { status: 409 });
  assert.equal((await f.read()).spentTokens, 0);
  assert.equal((await f.view()).director.status, 'stopped');
});

test('restarting after an unconfirmed generation never creates a second ticket', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const step = () =>
    supervise(f.id, f.call, (invoke) =>
      drive(f.id, invoke, async () => {
        calls++;
        throw Error('lost receipt');
      }),
    );
  await assert.rejects(step, /lost receipt/);
  assert.equal((await f.view()).director.status, 'failed');
  assert.deepEqual((await f.view()).alerts, ['failed']);
  assert.doesNotMatch(statusView(await f.status()), /tools\/director/);
  const before = await f.read();
  assert.deepEqual(await step(), { state: 'inflight' });
  assert.deepEqual(await f.read(), before);
  f.advance(600000);
  const expired = await f.status();
  assert.equal(expired.phase, 'unknown');
  assert.deepEqual(expired.alerts, ['unconfirmed']);
  assert.match(statusView(expired), /禁止重放/);
  assert.deepEqual(await step(), { state: 'done', reason: 'unknown' });
  assert.equal(calls, 1);
  assert.equal((await f.read()).spentTokens, 100);
});

test('a late receipt can settle after takeover; the replacement sees the queued job', async (t) => {
  const f = await fixture(t),
    a = crypto.randomUUID(),
    b = crypto.randomUUID();
  await f.session(a);
  const { token } = await f.tick(a);
  f.advance(61000);
  await f.session(b);
  const receipt = {
    id: f.id,
    token,
    files: { 'main.py': 'print(1)' },
    tokens: 15,
    micros: 2,
    note: 'private-note',
  };
  const { job } = await f.call('proposal', receipt);
  await assert.rejects(f.call('proposal', receipt), { status: 409 });
  assert.deepEqual(await f.tick(b), { state: 'waiting' });
  const report = await f.status();
  assert.equal(report.phase, 'judging');
  assert.equal(report.latest.id, job);
  assert.equal(report.latest.progress.waiting, 'unavailable');
  assert(!JSON.stringify(report).includes('private-note'));
  assert.equal((await f.read()).spentTokens, 15);
});

test('incomplete task records stay visible without offering unsafe controls', async (t) => {
  const f = await fixture(t);
  const task = await f.read();
  delete task.jobs;
  await f.db.save(task);
  const html = researchTable([await f.view()]);
  assert.match(html, /任务记录不完整/);
  assert.doesNotMatch(html, /data-action/);
  await assert.rejects(f.status(), { status: 409 });
});

test('a paused reservation still becomes unconfirmed without polling the director or replaying', async (t) => {
  const f = await fixture(t);
  await f.tick();
  await f.control('pause');
  const paused = await f.read();
  assert.deepEqual((await f.view()).alerts, []);
  f.advance(600000);
  assert.deepEqual((await f.view()).alerts, ['unconfirmed']);
  assert.deepEqual((await f.status()).alerts, ['unconfirmed']);
  assert.deepEqual(await f.read(), paused);
});

test('queue and idle clocks follow real claims, renewals, checkpoints and a retry', async (t) => {
  const f = await fixture(t, { steps: 2 });
  const { token } = await f.tick();
  const { job } = await f.call('proposal', {
    id: f.id,
    token,
    files: { 'main.py': 'print(1)' },
    note: '',
    tokens: 12,
    micros: 1,
  });
  async function expect(alerts, seconds) {
    const r = await f.status();
    assert.deepEqual(r.alerts, alerts);
    assert.deepEqual((await f.view()).alerts, alerts);
    assert.equal(r.idleSeconds, seconds);
    return statusView(r);
  }
  f.advance(59999);
  await expect([], 59);
  f.advance(1);
  assert.match(await expect(['queue'], 60), /核对匹配的算力节点/);
  const { id } = await f.api('access', { project: f.project, role: 'runner', name: 'Local', trusted: true });
  const call = async (op, x) => runner(f.db, await f.db.get('identity', id), op, x);
  const claim = () => call('claim', { environment: 'local', profiles: ['standard'], segmented: true });
  const first = await claim();
  const ticket = { job, index: first.index, token: first.token };
  await expect([], 0);
  f.advance(70000);
  await call('heartbeat', ticket);
  f.advance(50000);
  assert.match(await expect(['quiet'], 120), /仍有有效租约/);
  await call('checkpoint', { ...ticket, step: 1, state: 'private', ms: 1, cpu: 1, memory: 1 });
  await expect([], 0);
  f.advance(120000);
  assert.match(await expect(['quiet'], 120), /未按时回报/);
  const replacement = await claim();
  assert.notEqual(replacement.token, first.token);
  await expect(['quiet'], 120);
  await assert.rejects(call('heartbeat', ticket), { status: 409 });
  assert(!('watch' in (await f.api('job', { id: job, poll: true }))));
  await call('result', {
    ...ticket,
    token: replacement.token,
    report: { status: 'ok', score: 1, ms: 10, cpu: 5, memory: 10, p95: 10, p99: 10 },
  });
  await expect([], undefined);
  assert.equal((await f.status()).phase, 'settle');
  assert.equal(watchWindow(30000, 5).windowMs, 210000);
});

test(
  'a heartbeat failure lets the current receipt finish but stops the next tick',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    let notify;
    const beat = new Promise((resolve) => {
      notify = resolve;
    });
    const invoke = async (op, data) => {
      if (op === 'directorsession' && data.action === 'beat') {
        notify();
        throw Error('heartbeat offline');
      }
      return f.call(op, data);
    };
    await assert.rejects(
      supervise(
        f.id,
        invoke,
        async (guarded) => {
          await drive(f.id, guarded, async () => {
            await beat;
            return { files: { 'main.py': 'print(1)' }, note: 'receipt', tokens: 5, micros: 1 };
          });
          await guarded('tick', { id: f.id });
        },
        5,
      ),
      /heartbeat offline/,
    );
    const task = await f.view();
    assert.equal(task.jobs.length, 1);
    assert.equal(task.spentTokens, 5);
    assert.equal(task.director.status, 'failed');
  },
);
