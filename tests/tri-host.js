import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { arenaApi } from '../server/arena.js';
import { runner } from '../server/scheduler.js';
import { setup } from './database.js';
import { engines } from './tri-engines.js';

const source = (expr) => ({ language: 'python', files: { 'main.py': `n=int(input())\nprint(${expr})` } });
const reference = source('n*n'),
  wrong = source('n+n');
const cases = ['sample', 'dev', 'official', 'final', 'general', 'official', 'official'].map((tier, i) => ({
  tier,
  input: String(i + 3),
  expected: String((i + 3) ** 2),
}));
const ticket = ({ job, index, token }) => ({ job, index, token });

test('three physical engines: verify, lose a reply, recover, publish and resubmit', async (t) => {
  const peers = await engines(process.argv.slice(2));
  t.diagnostic('Three distinct Docker engines; matching pinned Linux image and judge sources');
  const { db, env } = setup(t);
  const objects = new Map();
  env.STORE = {
    put: async (k, v) => objects.set(k, v),
    get: async (k) => (objects.has(k) ? { text: async () => objects.get(k) } : null),
  };
  const project = db.create('project', 'root', { name: 'Synthetic', language: 'python', public: false });
  const identity = (role, name = role, options = {}) =>
    db.create('identity', project.id, { role, name, ...options });
  const author = identity('author'),
    member = identity('member');
  const nodes = peers.map(({ name }) =>
    identity('runner', name, {
      trusted: true,
      location: 'local',
      types: ['standard'],
      languages: ['python'],
      profiles: ['standard'],
      memoryMB: 512,
    }),
  );
  await db.save(project, author, member, ...nodes);
  const api = (op, x, user = author) => arenaApi(db, user, op, x);
  const admin = { role: 'admin', id: 'admin' };
  const call = async (i, op, data) => runner(db, await db.get('identity', nodes[i].id), op, data, true);
  const claim = (i) => call(i, 'claim', { environment: peers[i].name, profiles: ['standard'] });
  const result = (i, task, report) => call(i, 'result', { ...ticket(task), report });
  async function evaluate(i, task, src, status = 'ok') {
    assert.deepEqual(task.source.files, src.files);
    const report = await peers[i].judge(task);
    assert.equal(report.status, status, `${peers[i].name}: expected ${status}, got ${report.status}`);
    return report;
  }
  async function wave(job, stage, start = 0) {
    const tasks = await Promise.all(peers.map((_, i) => claim(i)));
    assert.deepEqual(tasks.map((r) => r.index).sort(), [start, start + 1, start + 2]);
    for (const task of tasks) {
      assert.equal(task.job, job);
      assert.equal(task.stage, stage);
      assert.equal(task.leaseSeconds, 45);
    }
    return tasks;
  }

  const draft = await api('draft', {
    project: project.id,
    problem: {
      code: 'Square',
      title: 'Square',
      statement: 'Print n squared.',
      type: 'standard',
      languages: ['python'],
      cases,
    },
  });
  const { id } = await api('verifydraft', { id: draft.id, rev: draft.rev, reference, wrong });
  const view = () => api('verification', { id });
  for (const start of [0, 3]) {
    const tasks = await wave(id, 'verify', start);
    assert.equal((await view()).inFlight, 3);
    await Promise.all(tasks.map(async (task, i) => result(i, task, await evaluate(i, task, reference))));
  }
  // Withhold just the last WSL reply, so the takeover doesn't depend on how
  // many other points finish within 45 s. No service, clock or network changes.
  const lost = await claim(2);
  assert.equal(lost.index, 6);
  const lease = (await db.get('verification', id)).leases[lost.index];
  const late = await evaluate(2, lost, reference);
  await wait(Math.max(0, lease.until - Date.now() - 15000));
  const pending = await view();
  assert.deepEqual([pending.passed, pending.tested, pending.inFlight, pending.score], [6, 0, 1, undefined]);
  assert(pending.renewalSeconds > 0 && pending.renewalSeconds <= 20);
  assert.equal(await claim(1), null);
  await wait(Math.max(0, lease.until - Date.now() + 50));
  assert.equal((await view()).overdue, 1);
  const replacement = await claim(1);
  assert.equal((await view()).overdue, undefined);
  assert.equal(replacement.index, lost.index);
  assert.deepEqual(replacement.test, lost.test);
  await assert.rejects(call(2, 'heartbeat', ticket(lost)), { status: 409 });
  await assert.rejects(result(2, lost, late), { status: 409 });
  await result(1, replacement, await evaluate(1, replacement, reference));
  t.diagnostic(
    `WSL → Linux takeover after ${Date.now() - lease.started} ms; stale heartbeat and result rejected`,
  );
  const probe = await claim(0);
  assert.equal(probe.index, cases.length);
  assert.equal(probe.test.tier, 'official');
  assert.equal(await claim(1), null);
  await result(0, probe, await evaluate(0, probe, wrong, 'wrong'));
  const verified = await view();
  assert.deepEqual(
    [verified.state, verified.passed, verified.tested, verified.score, verified.retries],
    ['done', 7, 1, 1, 1],
  );

  const version = await api('publish', { id: draft.id, rev: draft.rev + 1 }, admin);
  const arena = await api('arena', { version: version.id, title: 'Synthetic' }, admin);
  const submit = (src) => api('submit', { arena: arena.id, ...src }, member);
  const board = () => api('board', { id: arena.id }, member);
  const bad = await submit(wrong);
  const first = await claim(0);
  assert.equal(first.job, bad.id);
  await result(0, first, await evaluate(0, first, wrong, 'wrong'));
  assert.equal((await api('job', { id: bad.id }, member)).failure, 'wrong');
  assert.deepEqual((await board()).rows, []);
  const good = await submit(reference);
  const official = await wave(good.id, 'official');
  await Promise.all(
    official.map(async (task, i) => {
      assert.equal(task.test.tier, 'official');
      await result(i, task, await evaluate(i, task, reference));
    }),
  );
  const job = await db.get('job', good.id);
  assert.equal(job.state, 'done');
  assert.deepEqual(Object.values(job.attempts), [1, 1, 1]);
  assert.deepEqual(new Set(Object.values(job.parts).map((x) => x.runner)), new Set(nodes.map((n) => n.id)));
  const { rows, ranks } = await board();
  assert.deepEqual(ranks.score, [good.id]);
  assert.equal(rows[0].scores.score, 1);
  t.diagnostic('Reference 7/7, one reassignment, negative control wrong; member wrong → 3/3, rank 1');
});
