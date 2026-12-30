import assert from 'node:assert/strict';
import test from 'node:test';
import { arenaApi } from '../server/arena.js';
import { recordExperiment } from '../server/experiment-run.js';
import { fleet } from '../server/units.js';
import { simulate, unit } from './orch-fixture.js';
import { setup } from './database.js';

const admin = { role: 'admin', id: 'admin' };
const hello = { environment: 'pinned-image', profiles: ['standard'] };
const ticket = ({ job, index, token }) => ({ job, index, token });
const report = {
  status: 'ok',
  score: 1,
  ms: 10,
  memory: 100,
  cpu: 8,
  p95: 10,
  p99: 10,
  diagnostic: 'private-report',
};

async function fixture(t) {
  const { db, env } = setup(t);
  const objects = new Map();
  env.STORE = { put: (k, v) => objects.set(k, v), get: (k) => ({ text: () => objects.get(k) }) };
  const api = (op, data, user = admin) => arenaApi(db, user, op, data);
  const { id: project } = await api('project', { name: 'Experiment', language: 'python' });
  const grant = (name, opts = {}) =>
    opts.role ? api('access', { project, name, ...opts }) : unit(db, project, name, opts);
  const member = await grant('Author', { role: 'member' });
  const { id: node } = await grant('Local'),
    { id: other } = await grant('Other'),
    { id: cloud } = await grant('Cloud', { location: 'cloud' });
  const draft = await api('draft', {
    project,
    problem: {
      title: 'Test',
      code: 'Demo',
      statement: 'Echo',
      type: 'standard',
      repeat: 3,
      cases: ['dev', 'official', 'official', 'final', 'general'].map((tier, i) => ({
        tier,
        input: `private-${i}`,
        expected: `private-${i}`,
        weight: i === 1 ? 3 : 1,
      })),
    },
  });
  const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
  const { id: arena } = await api('arena', { version, title: 'Demo' });
  const submit = (code, extra = {}) =>
    api('submit', { arena, language: 'python', files: { 'main.py': code }, ...extra }, member);
  const call = async (op, data, id = node, recovering = false) =>
    simulate(db, await db.get('fixtureUnit', id), op, data, true, recovering);
  const claim = (id, env = hello, recovering) => call('claim', env, id, recovering);
  const finish = (task, patch = {}) => call('result', { ...ticket(task), report: { ...report, ...patch } });
  const pass = async (code, extra) => {
    const job = await submit(code, extra);
    for (let i = 0; i < job.total; i++) {
      const task = await claim();
      assert.equal(task.job, job.id);
      assert.equal(task.problem.repeat, 3);
      await finish(task);
    }
    return job.id;
  };
  const pair = { base: await pass('print(input())'), candidate: await pass('print(input()) # candidate') };
  for (const id of [other, cloud]) assert.equal(await claim(id), null);
  const start = (extra = {}) => api('startexperiment', { ...pair, node, ...extra });
  return {
    db,
    api,
    call,
    claim,
    finish,
    submit,
    pass,
    project,
    member,
    arena,
    node,
    other,
    cloud,
    pair,
    start,
  };
}

test('exclusive starts and fixed inventory; ordinary submissions preempt between pairs; no quota, score or private report changes', async (t) => {
  const { db, api, claim, finish, submit, project, arena, node, other, pair, start } = await fixture(t);
  const states = await Promise.allSettled([start(), start()]);
  assert.equal(states.filter((s) => s.status === 'fulfilled').length, 1);
  assert.equal(states.find((s) => s.reason).reason.status, 409);
  const { id } = states.find((s) => s.value).value;
  await assert.rejects(start({ node: other }), { status: 409 });
  await assert.rejects(start({ base: pair.candidate, candidate: pair.base }), { status: 409 });
  assert.equal(await claim(other), null);
  assert.equal(await claim(node, { ...hello, environment: 'changed' }), null);
  const inspect = () => api('experiment', { id });
  assert.equal((await inspect()).progress.waiting, 'environment');
  assert.equal(await claim(node, hello, true), null);
  const normal = await submit('print(input())');
  for (let i = 0; i < 2; i++) {
    const task = await claim();
    assert.equal(task.job, normal.id);
    await finish(task);
  }
  const before = await db.get('arena', arena);
  const board = await api('board', { id: arena });
  for (let i = 0; i < 16; i++) {
    const task = await claim();
    assert.equal(task.job, id);
    assert.equal(task.index, i);
    assert.equal(task.test.input, `private-${i % 4 < 2 ? 1 : 2}`);
    const candidate = 'ABAB BABA ABAB BABA'.replaceAll(' ', '')[i] === 'B';
    assert.equal(task.source.files['main.py'].includes('candidate'), candidate);
    assert.equal(task.problem.repeat, 1);
    if (!i) {
      assert.equal(await claim(), null);
      assert.equal((await fleet(db, project)).find((n) => n.id === node).lease.job, id);
      assert.ok(!JSON.stringify(await inspect()).includes(task.token));
    }
    await finish(task, { ms: (candidate ? 4 : 8) + (i % 4 < 2 ? 0 : 4) });
  }
  const result = await inspect();
  assert.equal(result.state, 'done');
  assert.deepEqual(result.summary.pairs, Array(4).fill([9, 5]));
  assert.equal(result.summary.recommendFinal, true);
  assert.doesNotMatch(JSON.stringify(result), /private-|pinned-image|parts|sources|leases|token/);
  assert.deepEqual((await api('experiments', pair)).history, [result]);
  assert.deepEqual(await db.get('arena', arena), before);
  assert.deepEqual(await api('board', { id: arena }), board);
  assert.equal((await db.list('job', project)).length, 3);
  for (const op of ['job', 'archive', 'final', 'source'])
    await assert.rejects(api(op, { id }), { status: 404 });
  await assert.rejects(api('cancelexperiment', { id }), { status: 409 });
});

test('only admins can select and manage official pairs; rejected claims, cancellation and late results do not finalize', async (t) => {
  const { api, start, pair, node, member, cloud, claim, call, finish, pass } = await fixture(t);
  await assert.rejects(start({ base: pair.candidate }), { status: 422 });
  await assert.rejects(start({ node: cloud }), { status: 409 });
  const dev = await pass('print(input())', { stage: 'dev' });
  await assert.rejects(start({ base: dev }), { status: 422 });
  await assert.rejects(start({ candidate: dev }), { status: 422 });
  const { id } = await start();
  const task = await claim();
  for (const [op, data] of Object.entries({
    experiments: pair,
    startexperiment: { ...pair, node },
    experiment: { id },
    cancelexperiment: { id },
  }))
    await assert.rejects(api(op, data, member), { status: 403 });
  await call('heartbeat', ticket(task));
  assert.equal((await api('cancelexperiment', { id })).state, 'cancelled');
  await assert.rejects(finish(task), { status: 409 });
  await assert.rejects(call('heartbeat', ticket(task)), { status: 409 });
  const next = await start();
  const first = await claim();
  assert.deepEqual(await finish(first, { status: 'infra' }), { retry: true });
  const retry = await claim();
  assert.equal(retry.index, first.index);
  assert.notEqual(first.token, retry.token);
  await assert.rejects(finish(first), { status: 409 });
  await finish(retry, { status: 'wrong' });
  const failed = await api('experiment', { id: next.id });
  assert.equal(failed.failure, 'wrong');
  assert.equal(failed.summary, undefined);
  assert.equal(await claim(), null);
});

test('screening rejects noise, zero clocks, retries and identical inputs; warns about higher peak memory', () => {
  function run(times, overrides = {}, memory = 100) {
    const job = { weights: [1], total: 8, parts: {}, attempts: {}, hasFinal: true, ...overrides };
    for (let i = 0; i < 8; i++) {
      const candidate = [1, 2, 5, 6].includes(i);
      recordExperiment(job, i, {
        ...report,
        ms: candidate ? times[Math.floor(i / 2)] : 100,
        memory: candidate ? memory : 100,
      });
    }
    return job.summary;
  }
  const yes = [92, 94, 90, 93];
  assert.equal(run(yes).recommendFinal, true);
  assert.equal(run(yes, { hasFinal: false }).recommendFinal, false);
  assert.equal(run(yes, { identical: true }).reason, 'identical');
  assert.equal(run(yes, { attempts: { 0: 2 } }).reason, 'retry');
  assert.equal(run([97, 98, 99, 98]).reason, 'small');
  assert.equal(run([90, 91, 93, 100]).reason, 'overlap');
  assert.equal(run([90, 91, 0, 92]).reason, 'invalid');
  assert.equal(run(yes, {}, 101).recommendFinal, false);
});
