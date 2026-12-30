import assert from 'node:assert/strict';
import test from 'node:test';
import { arenaApi } from '../server/arena.js';
import { research } from '../server/research.js';
import { simulate, unit } from './orch-fixture.js';
import { screenReport } from '../web/research.js';
import { setup } from './database.js';

const admin = { role: 'admin', id: 'admin' };
const waiting = { state: 'waiting' };
async function fixture(t, sharing = 'private') {
  const { db, env } = setup(t);
  const objects = new Map();
  env.STORE = { put: (k, v) => objects.set(k, v), get: (k) => ({ text: () => objects.get(k) }) };
  const api = (op, x, user = admin) => arenaApi(db, user, op, x);
  const { id: project } = await api('project', { name: 'Screening', language: 'python' });
  const grant = (role, name = role) => api('access', { project, name, role });
  const member = await grant('member'),
    director = await grant('director');
  const { id: node } = await unit(db, project, 'Pinned'),
    { id: other } = await unit(db, project, 'Other');
  const draft = await api('draft', {
    project,
    problem: {
      title: 'Echo',
      code: 'Echo',
      type: 'standard',
      statement: 'Echo',
      cases: ['official', 'final', 'general'].map((tier) => ({ tier, input: '1', expected: '1' })),
    },
  });
  const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
  const { id: arena } = await api('arena', { version, title: 'Trial', limit: 20, sharing });
  const call = async (id, op, data) => simulate(db, await db.get('fixtureUnit', id), op, data, true);
  const claim = (id = node, environment = 'fixed') =>
    call(id, 'claim', { profiles: ['standard'], environment });
  const finish = ({ job, index, token }, ms, patch = {}, id = node) =>
    call(id, 'result', {
      job,
      index,
      token,
      report: { status: 'ok', score: 1, ms, memory: 10, cpu: 5, p95: ms, p99: ms, ...patch },
    });
  const { id: base } = await api(
    'submit',
    { arena, language: 'python', files: { 'main.py': 'print(input())' } },
    member,
  );
  await finish(await claim(), 100);
  const create = (options = {}) =>
    research(db, admin, 'research', {
      arena,
      base,
      strategy: 'grid',
      limit: 4,
      minutes: 10,
      space: { x: [1, 2, 3, 4] },
      patience: 2,
      objective: 'ms',
      retest: { node, limit: 3 },
      ...options,
    });
  async function start(options) {
    const { id } = await create(options);
    const control = (op) => research(db, admin, op, { id });
    const read = () => db.get('task', id);
    const tick = () => research(db, director, 'tick', { id });
    return { id, control, read, tick };
  }
  async function completePair(ms, memory = 10) {
    for (const [index, side] of [0, 1, 1, 0, 0, 1, 1, 0].entries()) {
      const work = await claim();
      assert.deepEqual([work.stage, work.index], ['experiment', index]);
      await finish(work, side ? ms : 100, { memory: side ? memory : 10 });
    }
  }
  return {
    db,
    api,
    member,
    director,
    grant,
    project,
    node,
    other,
    base,
    arena,
    create,
    start,
    claim,
    finish,
    completePair,
  };
}

async function relaySetup(t, sharing = 'collab', names = ['A', 'B']) {
  const f = await fixture(t, sharing);
  const agents = [];
  for (const name of names) {
    const { id } = await f.grant('agent', name);
    agents.push({ id, model: 'fixture', strategy: name });
  }
  const options = {
    base: undefined,
    language: 'python',
    strategy: 'agent',
    space: {},
    relay: true,
    independentRounds: 1,
    agents,
    limit: 5,
    patience: 4,
    callTokens: 100,
    callMicros: 1,
    tokens: 500,
    micros: 5,
  };
  const begin = async (overrides = {}) => {
    const task = await f.start({ ...options, ...overrides });
    const propose = (ticket, n, parents = []) =>
      research(f.db, f.director, 'proposal', {
        id: task.id,
        token: ticket.token,
        files: { 'main.py': `print(1) #${n}` },
        note: `note${n}`,
        parents,
        tokens: 10,
        micros: 1,
      });
    async function run(ticket, n, ms, parents = []) {
      const { job } = await propose(ticket, n, parents);
      await f.finish(await f.claim(), ms, ms ? {} : { status: 'wrong', score: 0 });
      return job;
    }
    return { ...task, run, propose };
  };
  return { ...f, agents, options, begin };
}

test('preflight: scope, pinned environment and stale plans fail closed before reservation', async (t) => {
  const { begin, db, director, member, node, claim } = await relaySetup(t);
  const { id, read, control } = await begin();
  const before = await read();
  for (const actor of [member, { ...director, scope: 'other' }])
    await assert.rejects(research(db, actor, 'researchcheck', { id }), { status: 403 });
  const tick = (data) => research(db, director, 'tick', { id, ...data });
  const { rev, model } = await tick({ prepare: true });
  assert.equal((await control('researchcheck')).node, 'idle');
  await assert.rejects(tick({ ready: { rev, model: 'other' } }), { status: 409 });
  await claim(node, 'changed');
  assert.equal((await control('researchcheck')).node, 'unavailable');
  assert.deepEqual(await tick({ ready: { rev, model } }), { state: 'waiting', reason: 'nodeUnavailable' });
  assert.deepEqual(await read(), before);
  await control('pause');
  await control('resume');
  await assert.rejects(tick({ ready: { rev, model } }), { status: 409 });
  assert.equal((await read()).spentTokens, 0);
});

test('meter rejects inconsistent, forged or oversized data before settlement; concurrent proposals commit once', async (t) => {
  const { begin, db, director, agents, api, project, member } = await relaySetup(t);
  const { tick, id, read } = await begin();
  const { token } = await tick();
  const before = await read();
  const meter = { model: 'fixture', inputTokens: 5, outputTokens: 5, rate: { input: 0, output: 1 } };
  const send = (patch = {}) =>
    research(db, director, 'proposal', {
      id,
      token,
      files: { 'main.py': 'print(1)' },
      note: 'ok',
      tokens: 10,
      micros: 1,
      meter: { ...meter, ...patch },
    });
  for (const patch of [
    { inputTokens: 4 },
    { model: 'other' },
    { model: 'auto' },
    { rate: { input: 1_000_000, output: 1 } },
  ])
    await assert.rejects(send(patch), { status: 422 });
  for (const patch of [
    { agent: agents[1].id },
    { rate: { input: 0, output: 0 } },
    { reportedModel: 'a'.repeat(121) },
    { inputTokens: 1.5 },
    { outputTokens: -1 },
  ])
    await assert.rejects(send(patch), { name: 'ZodError' });
  assert.deepEqual(await read(), before);
  const results = await Promise.allSettled([send(), send()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.find((r) => r.status === 'rejected').reason.status, 409);
  const task = await read();
  assert.deepEqual(
    [task.spentTokens, task.spentMicros, task.jobs.length, task.ticket],
    [10, 1, 1, undefined],
  );
  assert.deepEqual(task.usage, [{ agent: agents[0].id, round: 1, tokens: 10, micros: 1, meter }]);
  assert.deepEqual((await api('workspace', { project }, member)).tasks, []);
  assert.equal((await api('job', { id: task.jobs[0] })).meter, undefined);
});

test('relay requires a collaborative cold start, sufficient opening and handoff budgets and quota', async (t) => {
  const privateTask = await relaySetup(t, 'private');
  await assert.rejects(privateTask.begin(), { status: 422 });
  const { begin, agents, base, node, api, arena, db } = await relaySetup(t);
  for (const invalid of [
    { base },
    { agents: agents.slice(1) },
    { agents: [agents[0], agents[0]] },
    { independentRounds: 0 },
    { retest: undefined },
    { limit: 2 },
    { tokens: 299 },
    { micros: 2 },
    { retest: { node, limit: 1 } },
  ])
    await assert.rejects(begin(invalid), { status: 422 });
  const trial = await db.get('arena', arena);
  await assert.rejects(
    begin({
      arena: (await api('arena', { version: trial.version, title: 'Low quota', limit: 1, sharing: 'collab' }))
        .id,
    }),
    { status: 422 },
  );
  assert.deepEqual(await db.list('task'), []);
});

test('relay skips the leader, requires the licensed parent and only rotates after confirmed promotion', async (t) => {
  const {
    begin,
    agents: [a, b],
    base,
    completePair,
  } = await relaySetup(t);
  const { run, tick, read, propose } = await begin();
  const first = await tick();
  assert.deepEqual(first.profile, a);
  const leader = await run(first, 1, 100);
  const second = await tick();
  assert.deepEqual([second.profile, second.references, second.recent, second.relay], [b, [], [], undefined]);
  await assert.rejects(propose(second, 2, [leader]), { status: 403 });
  const losing = await run(second, 2, 110);
  assert.deepEqual(await tick(), waiting);
  await completePair(110);
  const ticket = await tick();
  assert.deepEqual(ticket.profile, b);
  assert.deepEqual(ticket.relay, { parent: leader, outcome: 'baseline' });
  assert.deepEqual(
    ticket.references.map((r) => r.id),
    [leader, losing],
  );
  for (const parents of [[], [losing], [leader, base]])
    await assert.rejects(propose(ticket, 3, parents), { status: 403 });
  assert.deepEqual(await tick(), { state: 'inflight' });
  const held = await read();
  assert.deepEqual([held.spentTokens, held.spentMicros, held.jobs.length], [120, 3, 2]);
  const promoted = await run(ticket, 3, 150, [leader]);
  assert.deepEqual(await tick(), waiting);
  await completePair(50);
  const next = await tick();
  assert.deepEqual(next.profile, a);
  assert.deepEqual(next.relay, { parent: promoted, outcome: 'faster', wins: 4, reduction: 50 });
  assert.deepEqual(
    next.references.map((r) => r.id),
    [promoted, leader],
  );
  assert.doesNotMatch(JSON.stringify(next), /fixed|note2|note3/);
});

test('a third agent sees no other proposals until handoff; losing peer source stays out', async (t) => {
  const {
    begin,
    agents: [a],
    completePair,
  } = await relaySetup(t, 'collab', ['A', 'B', 'C']);
  const { run, tick } = await begin();
  const first = await run(await tick(), 1, 100);
  const winner = await run(await tick(), 2, 80);
  await tick();
  await completePair(80);
  const independent = await tick();
  assert.deepEqual([independent.references, independent.relay], [[], undefined]);
  await run(independent, 3, 50);
  await tick();
  await completePair(105);
  const handoff = await tick();
  assert.deepEqual(handoff.profile, a);
  assert.deepEqual(
    handoff.references.map((r) => r.id),
    [winner, first],
  );
});

for (const reason of ['noBaseline', 'identityRevoked', 'noChallenger'])
  test(`relay stops before charging again: ${reason}`, async (t) => {
    const {
      begin,
      agents: [, b],
      api,
    } = await relaySetup(t);
    const { run, tick, read } = await begin();
    await run(await tick(), 1, reason === 'noBaseline' ? 0 : 100);
    if (reason !== 'identityRevoked') await run(await tick(), 2, 0);
    if (reason !== 'noBaseline') await api('revoke', { id: b.id });
    assert.deepEqual(await tick(), { state: 'done', reason });
    const task = await read();
    assert.deepEqual(
      [task.spentTokens, task.history.length, task.ticket],
      [10 * task.jobs.length, task.jobs.length, undefined],
    );
  });

test('only an admin can opt in, with one seed, a bounded budget and a matching local node', async (t) => {
  const { api, member, project, arena, node, other, create } = await fixture(t);
  const query = { arena, language: 'python' };
  await assert.rejects(api('researchnodes', query, member), { status: 403 });
  const options = await api('researchnodes', query);
  assert.equal(options.total, 8);
  assert.deepEqual(
    options.nodes.map((n) => n.id),
    [node],
  );
  assert.equal(JSON.stringify(options).includes('fixed'), false);
  await assert.rejects(create({ retest: { node: other, limit: 1 } }), { status: 409 });
  await assert.rejects(create({ retest: { node, limit: 11 } }), { name: 'ZodError' });
  for (const patch of [{ seeds: [0, 1] }, { objective: 'score' }, { weights: { score: 0.5, ms: 0.5 } }])
    await assert.rejects(create(patch), { status: 422 });
  await create();
  assert.deepEqual((await api('workspace', { project }, member)).tasks, []);
});

test('racing ticks reserve once, skip memory regressions, promote only stable wins and stop on verified plateau', async (t) => {
  const { db, base, claim, finish, start, completePair } = await fixture(t);
  const { read, tick } = await start();
  const first = (await tick()).job;
  await finish(await claim(), 1);
  assert.deepEqual(await Promise.all([tick(), tick()]), [waiting, waiting]);
  assert.deepEqual(await tick(), waiting);
  assert.equal((await db.list('experiment')).length, 1);
  assert.equal((await read()).screen.used, 1);
  await completePair(50, 11);
  const second = (await tick()).job;
  let task = await read();
  assert.equal(task.history[0].review.outcome, 'memory');
  assert.equal(task.screen.leader, base);
  assert.deepEqual((await db.get('job', second)).parents, [base]);
  await finish(await claim(), 60);
  await tick();
  await completePair(60);
  const third = (await tick()).job;
  task = await read();
  assert.deepEqual([task.screen.stale, task.screen.leader, task.analysis.best.id], [0, second, first]);
  assert.deepEqual((await db.get('job', third)).parents, [base, second]);
  assert.match(screenReport(task), /独立终测/);
  await finish(await claim(), 80);
  assert.equal((await tick()).state, 'submitted');
  await finish(await claim(), 2, { status: 'wrong', score: 0 });
  assert.deepEqual(await tick(), { state: 'done', reason: 'plateau' });
  task = await read();
  assert.deepEqual(
    task.history.map((h) => h.review.outcome),
    ['memory', 'faster', 'slower', 'failed'],
  );
  assert.deepEqual([task.screen.leader, task.screen.used, task.screen.stale], [second, 2, 2]);
  assert.equal(await claim(), null);
});

test('incomparable slower initial result still gets a pair, never on a substitute machine or changed image', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { base, start, claim, finish, other, node, completePair, api, project } = await fixture(t);
  const { read, tick, control } = await start({ retest: { node, limit: 1 } });
  const alerts = async () => (await api('workspace', { project })).tasks[0].alerts;
  await tick();
  await finish(await claim(other), 200, {}, other);
  assert.equal(await claim(node, 'different'), null);
  assert.deepEqual(await tick(), waiting);
  let task = await read();
  assert.deepEqual([task.screen.waitingNode, task.screen.used, task.history.length], [true, 0, 0]);
  assert.equal(await claim(), null);
  assert.deepEqual(await tick(), waiting);
  assert.equal(await claim(other), null);
  assert.equal(await claim(node, 'different'), null);
  now += 60000;
  assert.deepEqual(await alerts(), ['queue']);
  const waitingPair = await control('researchstatus');
  assert.equal(waitingPair.pair.progress.waiting, 'unavailable');
  assert.deepEqual(waitingPair.alerts, ['queue']);
  await completePair(98);
  assert.deepEqual(await alerts(), []);
  assert.deepEqual(await tick(), { state: 'done', reason: 'retestLimit' });
  task = await read();
  assert.equal(task.history[0].review.outcome, 'small');
  assert.equal(task.screen.leader, base);
  assert.equal(task.jobs.length, 1);
});

test('cold start chooses first valid baseline, holds generation budget while waiting and prioritizes the reviewed leader', async (t) => {
  const { db, director, grant, start, claim, finish, completePair } = await fixture(t);
  const agent = await grant('agent');
  const { id, tick, read } = await start({
    base: undefined,
    language: 'python',
    strategy: 'agent',
    space: {},
    agents: [{ id: agent.id, model: 'fixture', strategy: 'fixture' }],
    tokens: 400,
    micros: 4,
    callTokens: 100,
    callMicros: 1,
  });
  async function propose(ticket, code, ms) {
    const { job } = await research(db, director, 'proposal', {
      id,
      token: ticket.token,
      files: { 'main.py': code },
      note: 'test',
      tokens: 10,
      micros: 1,
    });
    await finish(await claim(), ms);
    return job;
  }
  const first = await propose(await tick(), 'print(1)', 100);
  const second = await tick();
  assert.equal((await read()).history[0].review.outcome, 'baseline');
  await propose(second, 'print(input())', 5);
  assert.deepEqual(await tick(), waiting);
  assert.deepEqual(await tick(), waiting);
  const pending = await read();
  assert.deepEqual([pending.spentTokens, pending.spentMicros, pending.ticket], [20, 2, undefined]);
  await completePair(99);
  const next = await tick();
  assert.equal(next.references[0].id, first);
  assert.equal(JSON.stringify(next).includes('fixed'), false);
});

test('node contention does not charge a second task or lose its candidate', async (t) => {
  const { db, claim, finish, start } = await fixture(t);
  const a = await start(),
    b = await start();
  for (const task of [a, b]) {
    await task.tick();
    await finish(await claim(), 50);
  }
  await a.tick();
  assert.deepEqual(await b.tick(), waiting);
  const task = await b.read();
  assert.deepEqual([task.screen.used, task.screen.pending, task.history.length], [0, undefined, 0]);
  assert.equal((await db.list('experiment')).length, 1);
  await a.control('stop');
  await b.tick();
  assert.equal((await b.read()).screen.used, 1);
  assert.equal((await db.get('experiment', (await b.read()).screen.pending)).candidate, task.jobs[0]);
});

test('an expired queued pair cannot be claimed even without a director', async (t) => {
  const { db, claim, finish, start } = await fixture(t);
  const { tick, read } = await start();
  await tick();
  await finish(await claim(), 50);
  await tick();
  const run = await db.get('experiment', (await read()).screen.pending);
  run.deadline = Date.now() - 1;
  await db.save(run);
  assert.equal(await claim(), null);
  assert.equal((await db.get('experiment', run.id)).state, 'cancelled');
});

for (const mode of ['stop', 'deadline', 'frozen', 'cancelPair', 'failedPair'])
  test(`pending retest: ${mode} does not leave usable leases or advance the search`, async (t) => {
    const { db, api, arena, start, claim, finish, base } = await fixture(t);
    const { tick, control, read } = await start();
    await tick();
    await finish(await claim(), 50);
    await tick();
    const work = await claim();
    assert.equal(work.stage, 'experiment');
    if (mode === 'stop') {
      await control('pause');
      await assert.rejects(tick(), { status: 409 });
      await control('stop');
    } else {
      if (mode === 'deadline') {
        const task = await read();
        const run = await db.get('experiment', work.job);
        task.deadline = run.deadline = Date.now() - 1;
        await db.save(task, run);
        await assert.rejects(finish(work, 1), { status: 409 });
      } else if (mode === 'frozen') await api('freeze', { id: arena });
      else if (mode === 'cancelPair') await api('cancelexperiment', { id: work.job });
      else await finish(work, 10, { status: 'wrong', score: 0 });
      assert.equal((await tick()).reason, mode.endsWith('Pair') ? 'retestStopped' : mode);
    }
    await assert.rejects(finish(work, 1), { status: 409 });
    const task = await read();
    assert.deepEqual([task.jobs.length, task.screen.leader, task.screen.pending], [1, base, undefined]);
    assert.deepEqual((await db.get('experiment', work.job)).leases, {});
    assert.equal(await claim(), null);
  });
