import assert from 'node:assert/strict';
import test from 'node:test';
import { changedFiles, lineDiff } from '../web/version-diff.js';
import { pairMetrics, recentTrend } from '../web/feedback.js';

test('line edits align unchanged sections and number each side separately', () => {
  const left = 'head\nkeep\nold\nmore\nend';
  const right = 'head\ninsert\nkeep\nnew\nmore\nend';
  const diff = lineDiff(left, right);
  assert.equal(diff.page(0), '+ 2 │ insert\n− 3 │ old\n+ 4 │ new');
  assert.equal(diff.removed, 1);
  assert.equal(diff.added, 2);
  assert.equal(lineDiff(left, left).pages, 0);
  assert.equal(lineDiff(left, left + '\n').page(0), '+ 6 │ ');
  assert.equal(lineDiff(undefined, '').page(0), '+ 1 │ ');
  assert.equal(lineDiff('foo\r\nbar', 'foo\nbar').page(0), '− 1 │ foo␍\n+ 1 │ foo');
});

test('large changes use bounded alignment, with both sides readable across page breaks', () => {
  const file = (text) => 'prefix\n' + (text + '\n').repeat(1001) + 'suffix';
  const diff = lineDiff(file('old'), file('new'));
  assert.equal(diff.coarse, true);
  assert.equal(diff.pages, 34);
  const lines = Array.from({ length: diff.pages }, (_, i) => diff.page(i).split('\n')).flat();
  assert.equal(lines.length, 2002);
  assert.equal(lines[1000], '− 1002 │ old');
  assert.equal(lines[1001], '+ 2 │ new');
  assert.equal(lines.at(-1), '+ 1002 │ new');
  assert.equal(lineDiff(file('same') + 'a', file('same') + 'b').coarse, false);
  assert.equal(lineDiff(undefined, file('new')).page(1).split('\n')[0], '+ 61 │ new');
});

test('changed files include empty and prototype-like names and ignore parameter order', () => {
  const base = { files: { 'main.py': 'a', constructor: '', stable: 'ok' }, params: { x: 1, y: 2 } };
  const candidate = { files: { 'main.py': 'b', ['__proto__']: '', stable: 'ok' }, params: { y: 2, x: 1 } };
  assert.deepEqual(changedFiles(base, candidate), [
    { name: '修改 · main.py', before: 'a', after: 'b' },
    { name: '删除 · constructor', before: '', after: undefined },
    { name: '新增 · __proto__', before: undefined, after: '' },
  ]);
  const [meta] = changedFiles(base, { ...base, note: '<img>', parents: ['x'], language: 'cpp' });
  assert.deepEqual(JSON.parse(meta.after), {
    params: base.params,
    note: '<img>',
    parents: ['x'],
    language: 'cpp',
  });
});

const job = {
  owner: 'me',
  arena: 'A',
  version: 'v',
  stage: 'official',
  language: 'python',
  state: 'done',
  id: 'current',
  created: 100,
  finished: 120,
  scores: { score: 1, ms: 20, memory: 0, p95: 22, cost: 4 },
};
const base = {
  ...job,
  id: 'base',
  created: 50,
  finished: 80,
  scores: { score: 0, ms: 10, memory: 0, p95: 24, cost: 3 },
};

test('pair comparison measures candidate minus base, respects objectives and rejects unrelated results', () => {
  const rows = pairMetrics(base, job, { cost: 'max' });
  assert.deepEqual(
    rows.map((r) => [r.key, r.delta, r.improved]),
    [
      ['score', 1, true],
      ['ms', 10, false],
      ['memory', 0, false],
      ['p95', -2, true],
      ['cost', 1, true],
    ],
  );
  assert.equal(pairMetrics(job, base)[0].delta, -1);
  for (const patch of [
    { id: job.id },
    { version: 'old' },
    { arena: 'B' },
    { language: 'cpp' },
    { stage: 'dev' },
    { state: 'failed' },
  ]) {
    assert.deepEqual(pairMetrics({ ...base, ...patch }, job), []);
    assert.deepEqual(pairMetrics(job, { ...base, ...patch }), []);
  }
  assert.deepEqual(pairMetrics({ ...base, stage: 'final' }, { ...job, stage: 'final' }), []);
});

test('trend is chronological and limited to nine prior personal passes known at submission', () => {
  const ignored = [
    { owner: 'other' },
    { finished: 101 },
    { created: 100 },
    { stage: 'dev' },
    { language: 'cpp' },
    { state: 'failed' },
    { version: 'old' },
    { arena: 'B' },
  ].map((p) => ({ ...base, ...p }));
  assert.deepEqual(recentTrend(job, ignored), []);
  const runs = Array.from({ length: 14 }, (_, i) => ({
    ...base,
    id: String(i),
    created: i,
    finished: i + 1,
  }));
  const history = [job, ...ignored, ...runs.slice().reverse()];
  assert.deepEqual(recentTrend(job, history), [...runs.slice(-9), job]);
  assert.equal(history[0], job);
  assert.deepEqual(recentTrend({ ...job, state: 'running' }, history), []);
});
