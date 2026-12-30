import assert from 'node:assert/strict';
import test from 'node:test';
import { arenaApi } from '../server/arena.js';
import { simulate, publish } from './orch-fixture.js';
import { fleet } from '../server/units.js';
import { setup } from './database.js';

const admin = { role: 'admin', id: 'admin' };
const reference = { language: 'python', files: { 'main.py': 'private-reference' } };
const wrong = { language: 'cpp', files: { 'main.cpp': 'private-wrong' } };
const cases = ['sample', 'official', 'dev', 'official', 'final', 'general'].map((tier, i) => ({
  tier,
  input: `hidden-${i}`,
  expected: 'private-answer',
  weight: i + 1,
}));
const problem = {
  title: 'Test',
  code: 'T',
  type: 'standard',
  statement: 'test',
  languages: ['python', 'cpp'],
  cases,
};
const hello = { profiles: ['standard'], environment: 'mock' };
const ticket = ({ job, index, token }) => ({ job, index, token });
const report = {
  status: 'ok',
  score: 1,
  ms: 3,
  memory: 5,
  p95: 4,
  p99: 5,
  cpu: 3,
  diagnostic: 'private-diagnostic',
};

async function fixture(t, changes = {}, split = false) {
  const { db, env } = setup(t);
  const objects = new Map();
  env.STORE = {
    put: async (k, v) => objects.set(k, v),
    get: async (k) => ({ text: async () => objects.get(k) }),
  };
  const project = db.create('project', 'root', { language: 'python', public: true });
  const author = db.create('identity', project.id, { role: 'author' });
  const node = (options = {}) =>
    db.create('fixtureUnit', project.id, {
      location: 'local',
      trusted: true,
      types: ['standard'],
      profiles: ['standard'],
      memoryMB: 512,
      languages: ['python', 'cpp'],
      ...options,
    });
  const local = node(),
    peer = node(),
    cloud = node({ location: 'cloud' }),
    untrusted = node({ trusted: false });
  await db.save(project, author, local, peer, cloud, untrusted);
  const api = (op, x, user = author) => arenaApi(db, user, op, x);
  const p = { ...problem, ...changes };
  if (split) {
    p.shards = [];
    for (const part of [cases.slice(0, 3), cases.slice(3)])
      p.shards.push((await api('shard', { project: project.id, cases: part })).id);
    delete p.cases;
  }
  const draft = await api('draft', { project: project.id, problem: p });
  const start = { id: draft.id, rev: draft.rev, reference };
  const call = async (n, op, data) => simulate(db, await db.get('fixtureUnit', n.id), op, data);
  const claim = (n = local) => call(n, 'claim', hello);
  const result = (task, patch = {}, n = local) =>
    call(n, 'result', { ...ticket(task), report: { ...report, ...patch } });
  return {
    api,
    db,
    objects,
    author,
    project,
    local,
    peer,
    node,
    cloud,
    untrusted,
    start,
    call,
    claim,
    result,
  };
}

test('slow startup keeps parallel reference work but yields the final point and serial wrong probe', async (t) => {
  const { db, api, start, local, peer, claim, result } = await fixture(t);
  const slow = async () =>
    simulate(db, await db.get('fixtureUnit', local.id), 'claim', hello, true, false, '4000:4000');
  assert.equal(await claim(peer), null);
  const { id } = await api('verifydraft', { ...start, wrong });
  for (let i = 0; i < cases.length - 1; i++) await result(await slow());
  assert.equal(await slow(), null);
  await result(await claim(peer), {}, peer);
  assert.equal(await slow(), null);
  const probe = await claim(peer);
  assert.equal(probe.index, cases.length);
  assert.equal(await slow(), null);
  await result(probe, { status: 'wrong' }, peer);
  assert.equal((await api('verification', { id })).state, 'done');
});

test('only an admin can fork a verified revision into a private, pinned, repeatable draft', async (t) => {
  const { api, db, start, local, peer, cloud, untrusted, claim, result, project } = await fixture(
    t,
    { public: true },
    true,
  );
  const id = start.id;
  const preview = () => api('timingnodes', { id }, admin);
  await assert.rejects(api('timingnodes', { id }), { status: 403 });
  await assert.rejects(preview(), { status: 409 });
  await api('verifydraft', start);
  await assert.rejects(preview(), { status: 409 });
  for (const point of cases) await result(await claim());
  for (const n of [cloud, untrusted]) assert.equal(await claim(n), null);
  const original = await api('edit', { id });
  const { rev, nodes, points } = await preview();
  assert.equal(points, cases.length);
  assert.deepEqual(
    nodes.map((n) => n.id),
    [local.id],
  );
  const data = { id, rev, node: local.id, title: 'Timing', repeat: 5 };
  const copy = (patch) => api('timingdraft', { ...data, ...patch }, admin);
  await assert.rejects(api('timingdraft', data), { status: 403 });
  await assert.rejects(copy({ rev: rev + 1 }), { status: 409 });
  for (const node of [cloud, untrusted, peer]) await assert.rejects(copy({ node: node.id }), { status: 409 });
  for (const repeat of [2, 11, 3.5]) await assert.rejects(copy({ repeat }), /repeat/);
  const n = await db.get('fixtureUnit', local.id);
  await db.save({ ...n, paused: true });
  await publish(db, project.id);
  await assert.rejects(copy(), { status: 409 });
  await db.save({ ...(await db.get('fixtureUnit', local.id)), paused: false });
  await publish(db, project.id);
  const created = await copy();
  assert.deepEqual(await api('edit', { id }), original);
  assert.equal((await db.list('draft', project.id)).length, 2);
  assert.equal((await db.list('version', project.id)).length, 0);
  await assert.rejects(api('edit', { id: created.id }), { status: 403 });
  const fork = await api('edit', { id: created.id }, admin);
  assert.equal(fork.report, undefined);
  assert.deepEqual(fork.problem, {
    ...original.problem,
    public: false,
    title: data.title,
    repeat: 5,
    policy: 'dedicated',
    node: local.id,
  });
  const version = await api('publish', created, admin);
  const arena = await api('arena', { title: data.title, version: version.id }, admin);
  for (let i = 0; i < 2; i++) {
    await api('submit', { arena: arena.id, ...reference });
    assert.equal(await claim(peer), null);
    for (const jitter of [1, 4]) {
      const task = await claim();
      assert.equal(task.problem.repeat, 5);
      assert.equal(task.test.tier, 'official');
      await result(task, { metrics: { jitter: jitter + i } });
    }
  }
  const [a, b] = await db.list('job', project.id);
  const timing = await api('timing', { base: a.id, candidate: b.id });
  assert.deepEqual(timing, {
    placement: 'same',
    pinned: true,
    warmup: false,
    repeat: 5,
    jitter: { base: 3, candidate: 4 },
  });
});

test('sharded reference then negative control: no cloud, no duplicate lease, no contest visibility', async (t) => {
  const { api, db, objects, project, local, peer, cloud, untrusted, start, claim, result } = await fixture(
    t,
    {},
    true,
  );
  const { id } = await api('verifydraft', { ...start, wrong });
  assert.equal(await claim(cloud), null);
  assert.equal(await claim(untrusted), null);
  let source;
  for (const [i, c] of [...cases, cases[1], cases[3]].entries()) {
    const task = await claim();
    assert.equal(task.job, id);
    assert.equal(task.stage, 'verify');
    assert.equal(task.test.input, c.input);
    assert(!task.problem.cases && !task.problem.shards);
    assert.deepEqual(task.source.files, (i < 6 ? reference : wrong).files);
    if (i === 0) {
      source = task.sourceHash;
      assert.equal(await claim(local), null);
      assert.equal((await fleet(db, project.id)).find((n) => n.id === local.id).status, 'busy');
    }
    if (i >= 6) {
      assert.notEqual(task.sourceHash, source);
      assert.equal(await claim(peer), null);
    }
    await result(task, { score: i === 3 ? 4 : 1, status: i === 7 ? 'wrong' : 'ok' });
  }
  const view = await api('verification', { id }, admin);
  assert.equal(view.score, 3);
  assert.equal(view.durationMs, 24);
  assert.deepEqual([view.passed, view.tested, view.state], [6, 2, 'done']);
  assert.doesNotMatch(JSON.stringify(view), /private|hidden|token|source|hash|leases|parts/);
  assert(![...objects.values()].some((body) => body.includes('private-diagnostic')));
  assert.deepEqual((await api('edit', { id: start.id })).report, view);
  assert.equal(await claim(), null);
  const workspace = await api('workspace', { project: project.id }, admin);
  assert.deepEqual([workspace.jobs, workspace.versions, workspace.arenas], [[], [], []]);
  for (const op of ['job', 'source', 'cancel', 'lineage', 'final', 'archive', 'problem'])
    await assert.rejects(api(op, { id }, admin), { status: 404 });
  const published = await api('publish', { id: start.id, rev: start.rev + 1 }, admin);
  assert(!JSON.stringify(published).includes(id));
  await assert.rejects(api('verifydraft', { ...start, rev: start.rev + 2 }), { status: 409 });
});

test('three parallel leases, out-of-order scoring, then a serial probe in its own language', async (t) => {
  const { db, api, start, node, local, peer, claim, result } = await fixture(t, {}, true);
  const third = node(),
    spare = node(),
    cpp = node({ languages: ['cpp'] });
  local.languages = ['python'];
  await db.save(third, spare, cpp, local);
  const { id } = await api('verifydraft', { ...start, wrong });
  const view = () => api('verification', { id });
  const agents = [local, peer, third];
  const tasks = await Promise.all(agents.map(claim));
  const byIndex = tasks
    .map((task, i) => ({ task, n: agents[i] }))
    .sort((a, b) => a.task.index - b.task.index);
  assert.deepEqual(
    byIndex.map(({ task }) => task.index),
    [0, 1, 2],
  );
  assert.equal((await view()).inFlight, 3);
  assert.equal(await claim(spare), null);
  const [first, ...rest] = byIndex;
  await Promise.all(rest.map(({ task, n }) => result(task, {}, n)));
  for (let i = 3; i < 6; i++) {
    const task = await claim(spare);
    assert.equal(task.index, i);
    assert.equal(task.test.input, cases[i].input);
    await result(task, { score: i === 3 ? 4 : 1 }, spare);
  }
  const pending = await view();
  assert.deepEqual([pending.passed, pending.inFlight, pending.score], [5, 1, undefined]);
  assert.equal(await claim(cpp), null);
  assert.equal(await claim(spare), null);
  await result(first.task, {}, first.n);
  const ready = await view();
  assert.deepEqual([ready.currentLanguage, ready.score, ready.state], ['cpp', 3, 'running']);
  assert.equal(await claim(local), null);
  const probe = await claim(cpp);
  assert.equal(probe.index, 6);
  assert.equal(await claim(spare), null);
  await result(probe, { status: 'wrong' }, cpp);
  assert.equal((await view()).state, 'done');
});

test('earliest failure is deterministic and invalidates later leases, not earlier ones', async (t) => {
  for (const status of ['ok', 'timeout']) {
    const { db, api, node, start, claim, peer, call, result } = await fixture(t);
    const third = await db.save(node());
    const { id } = await api('verifydraft', { ...start, wrong });
    const a = await claim(),
      b = await claim(peer),
      c = await claim(third);
    await result(b, { status: 'wrong' }, peer);
    const v = await api('verification', { id });
    assert.deepEqual([v.state, v.inFlight, v.checkingPrefix, v.failure], ['running', 1, true, undefined]);
    assert.equal(await claim(peer), null);
    await assert.rejects(call(third, 'heartbeat', ticket(c)), { status: 409 });
    await assert.rejects(result(c, {}, third), { status: 409 });
    await result(a, { status });
    const done = await api('verification', { id });
    assert.deepEqual(
      [done.state, done.failure, done.point],
      status === 'ok' ? ['failed', 'wrong', 2] : ['failed', 'timeout', 1],
    );
    assert.equal(await claim(), null);
  }
});

test('pending failure still allows earlier point takeover, including lease exhaustion', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { api, start, claim, peer, result } = await fixture(t);
  const { id } = await api('verifydraft', start);
  const first = await claim();
  await result(await claim(peer), { status: 'wrong' }, peer);
  for (let i = 0; i < 2; i++) {
    now += 91000;
    assert.equal((await claim(peer)).index, 0);
  }
  await assert.rejects(result(first), { status: 409 });
  now += 91000;
  assert.equal(await claim(), null);
  const v = await api('verification', { id });
  assert.deepEqual([v.state, v.failure, v.point, v.retries], ['failed', 'infra', 1, 2]);
});

test('renewal, missing replies and immediate infra retries are distinct in the author view', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, api, start, local, peer, claim, call, result } = await fixture(t);
  const { id } = await api('verifydraft', start);
  const view = () => api('verification', { id });
  const short = await simulate(db, local, 'claim', hello, true);
  const normal = await claim(peer);
  now += 24999;
  assert.equal((await view()).renewalSeconds, undefined);
  now++;
  assert.equal((await view()).renewalSeconds, 20);
  await call(local, 'heartbeat', ticket(short));
  await call(peer, 'heartbeat', ticket(normal));
  assert.equal((await view()).renewalSeconds, undefined);
  now += 20000;
  await call(peer, 'heartbeat', ticket(normal));
  now += 10000;
  assert.equal((await view()).renewalSeconds, 15);
  now += 15000;
  const mixed = await view();
  assert.deepEqual([mixed.inFlight, mixed.renewalSeconds, mixed.overdue, mixed.retries], [1, 20, 1, 0]);
  for (const value of [local.id, peer.id, short.token, normal.token])
    assert(!JSON.stringify(mixed).includes(value));
  await result(normal, { status: 'infra' }, peer);
  const idle = await view();
  assert.deepEqual([idle.inFlight, idle.overdue, idle.renewalSeconds], [0, 1, undefined]);
  assert.equal((await claim(peer)).index, short.index);
  assert.equal((await view()).overdue, undefined);
  const cancelled = await api('cancelverify', { id });
  assert(!('overdue' in cancelled || 'renewalSeconds' in cancelled || 'inFlight' in cancelled));
});

test('queue hints reflect matching trusted local workers without exposing their details', async (t) => {
  const { db, api, start, local, peer } = await fixture(t);
  const { id } = await api('verifydraft', start);
  for (const [patch, reason] of [
    [{ trusted: false }, 'unavailable'],
    [{ trusted: true, languages: ['cpp'] }, 'mismatch'],
    [{ languages: ['python'], paused: true }, 'paused'],
    [{ paused: false, offline: true }, 'offline'],
    [{ offline: false, inventory: { ...hello, dependencies: { standard: ['other'] } } }, 'environment'],
    [{ inventory: { ...hello, dependencies: {} } }, 'ready'],
  ]) {
    for (const n of [local, peer]) {
      n.inventory ??= { ...hello, dependencies: {} };
      n.seen = Date.now();
      Object.assign(n, patch);
    }
    await db.save(local, peer);
    await publish(db, local.scope);
    const v = await api('verification', { id });
    assert.equal(v.waiting, reason);
    assert.doesNotMatch(JSON.stringify(v), /mock|inventory|token|unitId|hidden|private/);
    assert(!JSON.stringify(v).includes(local.id));
  }
});

test('additional verification slots yield to contest submissions; busy workers are distinguished', async (t) => {
  const { api, project, start, local, peer, claim } = await fixture(t);
  const draft = await api('draft', { project: project.id, problem: { ...problem, code: 'Other' } });
  const version = await api('publish', { id: draft.id, rev: draft.rev }, admin);
  const arena = await api('arena', { version: version.id, title: 'Contest' }, admin);
  const { id } = await api('verifydraft', start);
  const first = await claim(local);
  const job = await api('submit', { ...reference, arena: arena.id });
  assert.equal(first.job, id);
  assert.equal((await claim(peer)).job, job.id);
  await api('cancelverify', { id });
  assert.equal((await claim(local)).job, job.id);
  const again = await api('verifydraft', { ...start, rev: start.rev + 1 });
  assert.equal((await api('verification', { id: again.id })).waiting, 'busy');
});

test('only the author of this draft or an administrator can see and manage the run', async (t) => {
  const { api, author, project, start } = await fixture(t);
  const { id } = await api('verifydraft', start);
  for (const u of [
    { role: 'guest' },
    { ...author, role: 'member' },
    { ...author, role: 'viewer' },
    { ...author, role: 'agent' },
    { ...author, id: crypto.randomUUID() },
    { ...author, scope: crypto.randomUUID() },
  ]) {
    await assert.rejects(api('edit', { id: start.id }, u), { status: 403 });
    for (const op of ['verification', 'cancelverify', 'verifydraft'])
      await assert.rejects(api(op, op === 'verifydraft' ? start : { id }, u), { status: 403 });
  }
  const guest = await api('workspace', { project: project.id }, { role: 'guest' });
  assert(!JSON.stringify(guest).includes(id));
  assert.equal((await api('cancelverify', { id }, admin)).state, 'cancelled');
});

test('admin editing a draft does not grant its author access to someone else’s shards', async (t) => {
  const { api, project, start } = await fixture(t);
  const shard = await api('shard', { project: project.id, cases }, admin);
  const { cases: unused, ...definition } = problem;
  const { rev } = await api(
    'draft',
    {
      project: project.id,
      id: start.id,
      rev: start.rev,
      problem: { ...definition, shards: [shard.id] },
    },
    admin,
  );
  await assert.rejects(api('verifydraft', { ...start, rev }), { status: 403 });
  assert.equal((await api('verifydraft', { ...start, rev }, admin)).state, 'queued');
});

test('race guards, cancellation, late results and invalidation after edit', async (t) => {
  const { api, db, project, start, local, peer, call, claim, result } = await fixture(t);
  const launched = await Promise.allSettled([api('verifydraft', start), api('verifydraft', start)]);
  assert.deepEqual(launched.map((v) => v.reason?.status ?? 200).sort(), [200, 409]);
  assert.equal((await db.list('verification')).length, 1);
  const { id } = launched.find((v) => v.value).value;
  const task = await claim();
  const parallel = await claim(peer);
  const edit = {
    project: project.id,
    id: start.id,
    rev: start.rev + 1,
    problem: { ...problem, title: 'Revised' },
  };
  await assert.rejects(api('draft', edit), { status: 409 });
  await assert.rejects(api('verifydraft', { ...start, rev: edit.rev }), { status: 409 });
  await assert.rejects(api('publish', { id: start.id, rev: edit.rev }, admin), { status: 409 });
  await api('cancelverify', { id });
  await assert.rejects(result(task), { status: 409 });
  await assert.rejects(result(parallel, {}, peer), { status: 409 });
  await assert.rejects(call(local, 'heartbeat', ticket(task)), { status: 409 });
  assert.equal(await claim(), null);
  await api('draft', edit);
  await assert.rejects(api('verification', { id }), { status: 409 });
  assert.equal((await api('edit', { id: start.id })).report, undefined);
});

test('infra retries and expired leases cannot skip a point or accept a stale result', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { api, start, claim, result } = await fixture(t);
  const { id } = await api('verifydraft', start);
  const first = await claim();
  now += 91000;
  const next = await claim();
  assert.equal(first.index, next.index);
  await assert.rejects(result(first), { status: 409 });
  assert.deepEqual(await result(next, { status: 'infra' }), { retry: true });
  await result(await claim(), { status: 'infra' });
  const v = await api('verification', { id });
  assert.deepEqual([v.state, v.failure, v.passed, v.point], ['failed', 'infra', 0, 1]);
});

test('wrong answers, failed probes and missing checker metrics never look verified', async (t) => {
  for (const [index, reason] of [
    [4, 'wrong'],
    [6, 'compile'],
    [7, 'accepted'],
    [1, 'metrics'],
  ]) {
    const { api, start, claim, result } = await fixture(t, {
      checker: 'fixture',
      objectives: { accuracy: 'max' },
    });
    const { id } = await api('verifydraft', { ...start, wrong });
    for (let i = 0; i <= index; i++)
      await result(await claim(), {
        status: i === index && ['wrong', 'compile'].includes(reason) ? reason : 'ok',
        metrics: i === index && reason === 'metrics' ? {} : { accuracy: 1 },
      });
    const v = await api('verification', { id });
    assert.deepEqual(
      [v.state, v.failure, v.point, v.tier],
      ['failed', reason, index >= 6 ? index - 5 : index + 1, index >= 6 ? 'official' : cases[index].tier],
    );
    assert.equal(await claim(), null);
  }
});

test('rejects missing data, non-local policies and source conflicts without writing a run', async (t) => {
  for (const changes of [
    { policy: 'cloud' },
    { cases: cases.slice(0, 4) },
    { sdk: { python: { 'main.py': 'sdk' } } },
    { repeat: 2 },
  ]) {
    const { db, objects, api, start } = await fixture(t, changes);
    const before = objects.size;
    await assert.rejects(api('verifydraft', start), { status: 422 });
    assert.equal(objects.size, before);
    assert.deepEqual(await db.list('verification'), []);
  }
});
