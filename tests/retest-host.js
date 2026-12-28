// Real local workerd, D1, R2 and Docker. No live identities or external model requests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { localWorker } from './local-worker.js';
import { judge } from './docker-judge.js';

test('bounded search → automatic paired retest → explicit final → export', async (t) => {
  const image = () =>
    execFileSync('docker', ['image', 'inspect', 'rust:1.98.0-bookworm', '--format', '{{.Id}}'], {
      encoding: 'utf8',
    }).trim();
  const environment = image();
  const { post, session, admin, dispose } = await localWorker('retest', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Search', language: 'python' });
  const member = await session(project, 'member', 0);
  const { id: node, token } = await api('access', {
    project,
    name: 'Local Docker',
    role: 'runner',
    trusted: true,
  });
  const peer = { headers: { Authorization: 'Bearer ' + token } };
  const claim = () => post(peer, 'claim', { profiles: ['standard'], environment });
  const draft = await api('draft', {
    project,
    problem: {
      title: 'Squares',
      code: 'Squares',
      type: 'standard',
      statement: 'Sum of squares below n.',
      cases: [
        { tier: 'official', input: '1000000', expected: '333332833333500000' },
        { tier: 'final', input: '10', expected: '285' },
        { tier: 'general', input: '0', expected: '0' },
      ],
    },
  });
  const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
  const { id: arena } = await api('arena', { version, title: 'Search', limit: 3 });
  const source = `import os,json
n=int(input())
fast=json.loads(os.environ['FORGE_PARAMS']).get('fast',0)
print(n*(n-1)*(2*n-1)//6 if fast else sum([i*i for i in range(n)]))`;
  async function execute(job, stage, index, fast) {
    const work = await claim();
    assert.deepEqual(
      [work.job, work.stage, work.index, work.source.params.fast ?? 0],
      [job, stage, index, fast],
    );
    assert.equal(work.test.tier, stage === 'final' ? ['final', 'general'][index] : 'official');
    const report = await judge(work);
    assert.equal(report.status, 'ok', report.diagnostic);
    await post(peer, 'result', { job, index, token: work.token, report });
    return report.ms;
  }
  const { id: base } = await post(member, 'submit', {
    arena,
    language: 'python',
    files: { 'main.py': source },
  });
  const before = await execute(base, 'official', 0, 0);
  const options = await api('researchnodes', { arena, language: 'python' });
  assert.equal(options.nodes[0].id, node);
  assert.equal(options.total, 8);
  const { id } = await api('research', {
    arena,
    base,
    strategy: 'grid',
    space: { fast: [1, 0] },
    seeds: [0],
    objective: 'ms',
    limit: 2,
    minutes: 5,
    retest: { node, limit: 1 },
  });
  const grant = await api('access', { project, role: 'director', name: 'Local Director' });
  const driver = { headers: { Authorization: 'Bearer ' + grant.token } };
  const run = crypto.randomUUID();
  const signal = (action, expected = 200) => post(driver, 'directorsession', { id, run, action }, expected);
  const tick = () => post(driver, 'tick', { id, run });
  const read = async () => (await api('workspace', { project })).tasks[0];
  await signal('start');
  await signal('start', 409);
  await post(admin, 'tick', { id }, 409);
  await post(driver, 'researchstatus', { id }, 403);
  const rev = (await read()).rev;
  await signal('beat');
  assert.equal((await read()).rev, rev);
  assert.equal((await read()).director.status, 'online');
  const { job } = await tick();
  const after = await execute(job, 'official', 0, 1);
  assert.deepEqual(await tick(), { state: 'waiting' });
  const pair = (await read()).screen.pending;
  assert.ok(pair);
  const snapshot = await api('researchstatus', { id });
  assert.equal(snapshot.phase, 'retest');
  assert.equal(snapshot.pair.id, pair);
  assert.equal(snapshot.latest.dispatch.nodes[0].name, 'Local Docker');
  assert(!JSON.stringify(snapshot).includes(run));
  for (const [index, fast] of [0, 1, 1, 0, 0, 1, 1, 0].entries())
    await execute(pair, 'experiment', index, fast);
  const experiment = await api('experiment', { id: pair });
  t.diagnostic(JSON.stringify({ environment, before, after, summary: experiment.summary }));
  assert.deepEqual(await tick(), { state: 'done', reason: 'retestLimit' });
  await signal('release');
  const task = await read();
  assert.equal(task.director.status, 'stopped');
  assert.equal(task.history[0].review.outcome, 'faster');
  assert.equal(task.screen.leader, job);
  assert.equal(task.screen.recommendFinal, true);
  assert.equal(await claim(), null);
  const board = () => post(member, 'board', { id: arena });
  const standings = await board();
  assert.equal(standings.rows.length, 2);
  await post(admin, 'archive', { id: job }, 409);
  const final = await api('final', { id: task.screen.leader });
  for (const i of [0, 1]) await execute(final.id, 'final', i, 1);
  const pkg = await api('archive', { id: final.id });
  assert.deepEqual([pkg.validation.final.score, pkg.validation.general.score], [1, 1]);
  const exported = await api('export', { id: pkg.id });
  assert.deepEqual(exported.source.params, { fast: 1, seed: 0 });
  assert.equal(exported.source.files['main.py'], source);
  assert.deepEqual(await board(), standings);
  assert.equal(image(), environment);
});
