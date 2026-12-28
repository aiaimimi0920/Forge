// Isolated Worker, D1 and R2 with the real local Docker judge. No production identities.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { localWorker } from './local-worker.js';
import { judge } from './docker-judge.js';

test('paired A/A control and A/B speedup on a single Docker engine', async (t) => {
  const image = () =>
    execFileSync('docker', ['image', 'inspect', 'rust:1.98.0-bookworm', '--format', '{{.Id}}'], {
      encoding: 'utf8',
    }).trim();
  const environment = image();
  const { post, session, admin, dispose } = await localWorker('paired', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Paired', language: 'python' });
  const user = await session(project, 'member', 0);
  const { id: node, token } = await api('access', { project, name: 'Docker', role: 'runner', trusted: true });
  const peer = { headers: { Authorization: 'Bearer ' + token } };
  const claim = () => post(peer, 'claim', { profiles: ['standard'], environment });
  const problem = {
    title: 'Squares',
    code: 'Squares',
    type: 'standard',
    statement: 'Sum of squares below n.',
    cases: [
      { tier: 'official', input: '1000000', expected: '333332833333500000' },
      { tier: 'final', input: '10', expected: '285' },
      { tier: 'general', input: '0', expected: '0' },
    ],
  };
  const draft = await api('draft', { project, problem });
  const version = await api('publish', { id: draft.id, rev: draft.rev });
  const { id: arena } = await api('arena', { version: version.id, title: 'Speed', limit: 3 });
  const slow = 'print(sum(i*i for i in range(int(input()))))';
  const fast = 'n=int(input()); print(n*(n-1)*(2*n-1)//6)';
  async function execute(id, code, index, stage) {
    const task = await claim();
    assert.equal(task.job, id);
    assert.equal(task.index, index);
    assert.equal(task.stage, stage);
    if (stage !== 'final') assert.equal(task.test.tier, 'official');
    assert.equal(task.source.files['main.py'], code);
    assert.equal(task.problem.repeat, 1);
    const report = await judge(task);
    assert.equal(report.status, 'ok', report.diagnostic);
    await post(peer, 'result', { job: id, index, token: task.token, report });
  }
  const ids = [];
  for (const code of [slow, slow, fast]) {
    const { id } = await post(user, 'submit', { arena, language: 'python', files: { 'main.py': code } });
    await execute(id, code, 0, 'official');
    ids.push(id);
  }
  const board = () => post(user, 'board', { id: arena });
  const before = await board();
  assert.equal(before.rows.length, 3);
  for (const i of [1, 2]) {
    const pair = { base: ids[0], candidate: ids[i] };
    const other = i === 1 ? slow : fast;
    await post(user, 'startexperiment', { ...pair, node }, 403);
    const { id, total } = await api('startexperiment', { ...pair, node });
    assert.equal(total, 8);
    for (const [index, code] of [slow, other, other, slow, slow, other, other, slow].entries())
      await execute(id, code, index, 'experiment');
    const run = await api('experiment', { id });
    assert.equal(run.state, 'done');
    assert.deepEqual((await api('experiments', pair)).history, [run]);
    assert.deepEqual(await board(), before);
    t.diagnostic(JSON.stringify(run.summary));
    assert.equal(run.summary.reason, i === 1 ? 'identical' : 'faster');
    await post(admin, 'archive', { id }, 404);
  }
  assert.equal(await claim(), null);
  await post(admin, 'archive', { id: ids[2] }, 409);
  const final = await api('final', { id: ids[2] });
  for (const index of [0, 1]) await execute(final.id, fast, index, 'final');
  const pkg = await api('archive', { id: final.id });
  assert.equal(pkg.validation.final.score, 1);
  assert.equal(pkg.validation.general.score, 1);
  const exported = await api('export', { id: pkg.id });
  assert.equal(exported.source.files['main.py'], fast);
  assert.deepEqual(await board(), before);
  assert.equal(image(), environment);
  t.diagnostic(environment);
});
