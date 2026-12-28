// Repeat an identical synthetic solution on independent engines. No production queue.
import assert from 'node:assert/strict';
import test from 'node:test';
import { localWorker } from './local-worker.js';
import { engines } from './tri-engines.js';

test('compare identical answers across three hosts and on one pinned runner', async (t) => {
  const peers = await engines(process.argv.slice(2));
  const { post, session, admin, dispose } = await localWorker('timing', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Timing', language: 'python' });
  const user = await session(project, 'member', 0);
  const nodes = [];
  for (const { name } of peers) {
    const { token, id } = await api('access', { project, name, role: 'runner', trusted: true });
    nodes.push({ id, headers: { Authorization: 'Bearer ' + token } });
  }
  const claim = (i) => post(nodes[i], 'claim', { profiles: ['standard'], environment: 'identical-image' });
  const source = 'print(sum(i*i for i in range(int(input()))))';
  const reference = { language: 'python', files: { 'main.py': source } };
  const problem = {
    title: 'Squares',
    code: 'Squares',
    type: 'standard',
    statement: 'Sum of squares below n.',
    cases: ['sample', 'dev', 'official', 'final', 'general'].map((tier) => ({
      tier,
      input: '1000000',
      expected: '333332833333500000',
    })),
  };
  async function verifiedCopy() {
    const { id, rev } = await api('draft', { project, problem });
    const run = await api('verifydraft', { id, rev, reference });
    for (const i of [1, 2, 0, 1, 0]) {
      const task = await claim(i);
      assert.equal(task.job, run.id);
      const report = await peers[i].judge(task);
      assert.equal(report.status, 'ok');
      const { job, token, index } = task;
      await post(nodes[i], 'result', { job, token, index, report });
    }
    const verified = await api('verification', { id: run.id });
    assert.equal(verified.state, 'done');
    assert.equal(verified.passed, 5);
    const options = await api('timingnodes', { id });
    assert.ok(options.nodes.some((n) => n.id === nodes[0].id));
    const data = { id, rev: options.rev, title: 'Fixed', node: nodes[0].id, repeat: 3 };
    await post(user, 'timingdraft', data, 403);
    const copy = await api('timingdraft', data);
    assert.deepEqual(await api('verification', { id: run.id }), verified);
    t.diagnostic('5/5 reference points accepted; admin copied verified revision without changing report');
    return copy;
  }
  for (const pinned of [false, true]) {
    const code = pinned ? 'Fixed' : 'Distributed';
    const draft = pinned
      ? await verifiedCopy()
      : await api('draft', { project, problem: { ...problem, title: code, repeat: 3 } });
    const version = await api('publish', { id: draft.id, rev: draft.rev });
    const { id: arena } = await api('arena', { version: version.id, title: code });
    const results = [];
    for (const i of pinned ? [0, 0] : [0, 1, 2]) {
      const { id } = await post(user, 'submit', { arena, ...reference });
      if (pinned) for (const other of [1, 2]) assert.equal(await claim(other), null);
      const task = await claim(i);
      assert.equal(task.job, id);
      assert.equal(task.problem.repeat, 3);
      const report = await peers[i].judge(task);
      assert.equal(report.status, 'ok');
      assert.ok(Number.isFinite(report.metrics.jitter) && report.metrics.jitter >= 0);
      assert.ok(report.ms > 0 && report.ms <= report.p95 && report.p95 === report.p99);
      const { job, token, index } = task;
      const done = await post(nodes[i], 'result', { job, token, index, report });
      assert.equal(done.state, 'done');
      const own = await post(user, 'job', { id });
      assert.equal(own.scores.ms, report.ms);
      assert.ok(!('details' in own || 'jitter' in own.scores));
      results.push({ id, jitter: report.metrics.jitter });
      t.diagnostic(
        `${code} ${peers[i].name}: median ${report.ms} ms, jitter ${report.metrics.jitter.toFixed(3)} ms`,
      );
    }
    for (const [i, a] of results.entries()) {
      for (const b of results.slice(i + 1)) {
        assert.deepEqual(await post(user, 'timing', { base: a.id, candidate: b.id }), {
          placement: pinned ? 'same' : 'differentNode',
          pinned,
          warmup: false,
          repeat: 3,
          jitter: { base: a.jitter, candidate: b.jitter },
        });
      }
    }
    const board = await post(user, 'board', { id: arena });
    assert.equal(board.rows.length, results.length);
    assert.ok(board.rows.every((row) => row.scores.score === 1 && !('jitter' in row.scores)));
  }
});
