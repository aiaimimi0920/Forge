import assert from 'node:assert/strict';
import test from 'node:test';
import { guidance, hotspots, mismatch, personalBests } from '../web/feedback.js';

const job = {
  id: 'current',
  owner: 'me',
  arena: 'a',
  version: 'v1',
  language: 'python',
  stage: 'official',
  state: 'done',
  created: 200,
  finished: 220,
  scores: { score: 1, ms: 4, cpu: 2, memory: 50, cost: -5 },
};
const prior = {
  ...job,
  id: 'a',
  created: 100,
  finished: 125,
  scores: { score: 0, ms: 3, cpu: 2, memory: 90 },
};

test('report selects each best separately, honors direction, and compares zero without dividing', () => {
  const other = { ...prior, id: 'b', scores: { score: 0, ms: 10, memory: 55, cost: -3 } };
  const rows = personalBests(job, [other, prior], { cost: 'min', ms: 'max' });
  assert.deepEqual(
    rows.map((r) => [r.key, r.best.id, r.delta, r.improved]),
    [
      ['score', 'a', 1, true],
      ['ms', 'b', -6, false],
      ['memory', 'b', -5, true],
      ['cpu', 'a', 0, false],
      ['cost', 'b', -2, true],
    ],
  );
  assert.deepEqual(personalBests(job, [prior, other], { cost: 'min', ms: 'max' }), rows);
});

test('no mixing entrants, tracks, versions, languages, failed runs or future results', () => {
  const unrelated = [
    { owner: 'peer' },
    { arena: 'b' },
    { version: 'v2' },
    { language: 'cpp' },
    { stage: 'dev' },
    { state: 'failed' },
    { created: 201, finished: 225 },
    { finished: 201 },
    { id: job.id },
  ].map((overrides) => ({ ...prior, ...overrides }));
  const rows = personalBests(job, unrelated, { cost: 'min' });
  assert.equal(rows.length, 5);
  assert.ok(rows.every((r) => !r.best && r.delta === undefined));
  assert.deepEqual(personalBests({ ...job, stage: 'final' }, [prior]), []);
  assert.deepEqual(personalBests({ ...job, state: 'cancelled' }, [prior]), []);
  assert.equal(personalBests(job, [prior], { cost: 'min' }).at(-1).best, undefined);
});

test('development mismatch locates the first Python whitespace token including missing and extra output', () => {
  assert.deepEqual(mismatch(' 1\u001c2\u00853', '1\t2\n9'), { clipped: false, index: 3, reason: '内容不同' });
  assert.equal(mismatch('a b', 'a').reason, '缺少输出');
  assert.equal(mismatch('a', 'a b').reason, '多余输出');
  assert.equal(mismatch('', 'extra').index, 1);
  assert.equal(mismatch('a', '').index, 1);
  assert.equal(mismatch('a', '\ufeffa').index, 1);
  assert.equal(mismatch('1 2 ', '1\n2').index, undefined);
  assert.equal(mismatch(undefined, '1').index, undefined);
});

test('a truncated Unicode prefix cannot prove missing or differing output beyond the preview', () => {
  const prefix = '🧩'.repeat(2000);
  assert.deepEqual(mismatch(prefix + 'tail', prefix), { clipped: true });
  assert.deepEqual(mismatch(prefix + ' tail', prefix), { clipped: true });
  assert.equal(mismatch('x', prefix).index, 1);
  assert.equal(mismatch(prefix, '🧩'.repeat(1999)).clipped, false);
  assert.deepEqual(mismatch('a b', 'a ' + ' '.repeat(1998)), { clipped: true });
});

test('guidance separates environment failures from answer or resource failures', () => {
  const hint = (failure) => guidance({ ...job, state: 'failed', failure });
  assert.match(hint('wrong'), /边界条件/);
  assert.match(hint('timeout'), /时间复杂度/);
  assert.match(hint('memory'), /递归深度/);
  assert.match(hint('infra'), /管理员/);
  assert.equal(guidance(job), '');
});

test('hotspots use actual test indices, only passed points, and distinguish ties', () => {
  const part = (index, ms, memory) => ({ status: 'ok', index, ms, memory });
  const rows = [part(51, 3, 4), part(58, 1, 5), part(62, 3, 1), { ...part(64, 9, 10), status: 'timeout' }];
  assert.deepEqual(hotspots(rows), [
    { label: '耗时最长', unit: 'ms', value: 3, index: 51, count: 2 },
    { label: '内存最高', unit: 'KiB', value: 5, index: 58, count: 1 },
  ]);
  assert.deepEqual(hotspots([part(0, 2, 3), part(1, 2, 3)]), []);
  assert.deepEqual(hotspots([rows[0], rows[3]]), []);
  assert.deepEqual(hotspots([]), []);
});
