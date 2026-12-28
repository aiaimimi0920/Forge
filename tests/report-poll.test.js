import assert from 'node:assert/strict';
import test from 'node:test';
import { watch } from '../web/report.js';

const job = { id: 'sample', stage: 'official', total: 1, completed: 0, state: 'queued' };
const ready = { ...job, progress: { waiting: 'ready' }, queueMs: 2300 };
const running = { ...job, state: 'running', progress: { inFlight: 1 }, queueMs: 2450 };
const done = { ...running, state: 'done', completed: 1, progress: { retries: 0 } };

function fixture(t, responses, fresh = true) {
  const dialog = Object.assign(new EventTarget(), { open: true });
  const root = { isConnected: true, querySelectorAll: () => [] };
  globalThis.document = { querySelector: () => dialog };
  t.after(() => {
    delete globalThis.document;
  });
  const calls = [];
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, JSON.parse(options.body), now]);
    const next = responses.shift();
    now += next.cost ?? 0;
    return { ok: true, json: async () => next };
  });
  let scheduled;
  t.mock.method(globalThis, 'setTimeout', (read, delay) => {
    assert.equal(scheduled, undefined);
    scheduled = { read, delay };
    return 123;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => {
    if (id === 123) scheduled = undefined;
  });
  const finish = t.mock.fn();
  watch(root, job, { history: [], onFinish: finish, fresh });
  return {
    root,
    calls,
    finish,
    close: () => dialog.dispatchEvent(new Event('close')),
    async step(delay) {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(scheduled?.delay, delay);
      if (delay == null) return;
      const { read } = scheduled;
      scheduled = undefined;
      now += delay;
      await read();
    },
  };
}

test('one early single-point read preserves the normal cadence and the first queue time', async (t) => {
  const f = fixture(t, [ready, { ...running, cost: 125 }, running, done]);
  await f.step(1200);
  assert.match(f.root.innerHTML, /首次领取前排队 2.45 秒/);
  await f.step(675);
  await f.step(2000);
  await f.step();
  assert.match(f.root.innerHTML, /首次领取前排队 2.45 秒/);
  assert.equal(f.finish.mock.callCount(), 1);
  assert.deepEqual(
    f.calls,
    [0, 1200, 2000, 4000].map((ms) => ['/api/job', { id: job.id, offset: 0, poll: true }, ms]),
  );
});

test('an early verdict ends polling after two reads', async (t) => {
  const f = fixture(t, [running, done]);
  await f.step(1200);
  await f.step();
  assert.equal(f.finish.mock.callCount(), 1);
  assert.equal(f.calls.length, 2);
});

test('a slow early read cannot trigger a catch-up burst', async (t) => {
  const f = fixture(t, [ready, { ...running, cost: 1400 }, done]);
  await f.step(1200);
  await f.step(250);
  await f.step();
  assert.equal(f.finish.mock.callCount(), 1);
});

test('no extra reads while offline; closing the report cancels the pending read', async (t) => {
  const f = fixture(t, [{ ...ready, progress: { waiting: 'offline' } }, running]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(f.root.innerHTML, /已排队 2.3 秒/);
  await f.step(2000);
  f.close();
  await f.step();
  assert.equal(f.calls.length, 2);
});

test('history reads do not accelerate even for a single running case', async (t) => {
  const f = fixture(t, [running, done], false);
  await f.step(2000);
  await f.step();
  assert.equal(f.finish.mock.callCount(), 1);
});

test('multi-point jobs retain the original interval', async (t) => {
  const f = fixture(t, [
    { ...running, total: 2 },
    { ...done, total: 2, completed: 2 },
  ]);
  await f.step(2000);
  await f.step();
});
