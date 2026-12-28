// An actual wrong answer followed by a correction shortly after the empty poll.
// One isolated project per engine so a faster peer cannot take the second job.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { warmPeers } from './candidate-engines.js';
import { localWorker } from './local-worker.js';

async function correction({ admin, post, session }, peer, i, baseline) {
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: peer.name, language: 'python' });
  const member = await session(project, 'member', i);
  const problem = {
    type: 'standard',
    title: 'Square',
    code: 'Square',
    policy: 'local',
    statement: 'Print the square.',
    timeMs: 3000,
    cases: [{ tier: 'official', input: '5', expected: '25' }],
  };
  const draft = await api('draft', { project, problem });
  const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
  const { id: arena } = await api('arena', { version, title: problem.title });
  const { token } = await api('access', { project, name: peer.name, role: 'runner', trusted: true });
  const headers = { Authorization: 'Bearer ' + token, 'X-Forge-Lease': 'short' };
  const send = (op, data) => post({ headers }, op, data);
  const submit = (code) => post(member, 'submit', { arena, language: 'python', files: { 'main.py': code } });
  let arrival,
    pauses = [];
  async function claim(message) {
    arrival = Date.now();
    assert.deepEqual(message, ['claim', peer.hello, pauses]);
    return send('claim', peer.hello);
  }
  async function judge(task, id, expected) {
    assert.equal(task.job, id);
    assert.equal(task.leaseSeconds, 45);
    const ticket = { job: id, index: task.index, token: task.token };
    const [report, trace] = await peer.run(task, () => send('heartbeat', ticket));
    assert.equal(report.status, expected);
    assert.deepEqual(
      trace.map((s) => s.mode),
      ['build', 'run'],
    );
    const { state } = await send('result', { ...ticket, report });
    return { state };
  }
  const wrong = await submit('print(int(input()))');
  const first = await judge(await claim(await peer.exchange(baseline)), wrong.id, 'wrong');
  assert.equal(first.state, 'failed');
  assert.equal(await claim(await peer.exchange(first)), null);
  const delayMs = baseline ? 2000 : 500;
  pauses = [delayMs / 1000];
  const empty = Date.now();
  const [next, fixed] = await Promise.all([
    peer.exchange(null).then(claim),
    wait(150).then(() => submit('print(int(input()) ** 2)')),
  ]);
  const claimMs = Date.now() - fixed.created;
  const checkAndPipeMs = arrival - empty - delayMs;
  const workerMs = Date.now() - arrival;
  const last = await judge(next, fixed.id, 'ok');
  const doneMs = Date.now() - fixed.created;
  assert.equal(last.state, 'done');
  assert.equal(await claim(await peer.exchange(last)), null);
  for (const [id, status] of [
    [wrong.id, 'wrong'],
    [fixed.id, 'ok'],
  ]) {
    const job = await post(member, 'job', { id, poll: true });
    assert.equal(job.state, status === 'ok' ? 'done' : 'failed');
    assert.equal(job.dispatch, undefined);
    assert.deepEqual((await api('job', { id, poll: true })).dispatch.handoffs, []);
  }
  return {
    name: peer.name,
    offsetMs: fixed.created - empty,
    delayMs,
    checkAndPipeMs,
    workerMs,
    claimMs,
    doneMs,
  };
}

test('empty poll to corrected answer on three real service loops', async (t) => {
  const runs = [];
  for (const baseline of [true, false, false, true]) {
    const before = runs.length;
    await t.test(baseline ? 'baseline' : 'candidate', async (t) => {
      const worker = await localWorker('poll', true);
      t.after(worker.dispose);
      const peers = await warmPeers(t, process.argv.slice(2), { poll: true });
      const replies = await Promise.allSettled(peers.map((p, i) => correction(worker, p, i, baseline)));
      for (const result of replies) if (result.status === 'rejected') throw result.reason;
      const rows = replies.map((r) => r.value);
      t.diagnostic(JSON.stringify(rows));
      runs.push(rows);
    });
    if (runs.length === before) return;
  }
  for (const [i, { name }] of runs[0].entries()) {
    const [a, b, c, d] = runs.map((rows) => rows[i].claimMs);
    assert.ok(b + c < a + d - 2000, `${name}: expected over 1 s mean improvement`);
  }
});
