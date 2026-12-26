import assert from 'node:assert/strict';
import test from 'node:test';
import { verify, verifyCommand } from '../tools/verify.js';
import { coverageReview } from '../web/coverage.js';

const cases = ['sample', 'official', 'dev', 'official', 'final', 'general'].map((tier) => ({
  tier,
  input: 'private',
  expected: 'secret',
}));
const problem = { code: 'A', title: 'A', statement: 'A', type: 'standard', cases };
const reference = { language: 'python', files: { 'main.py': 'print(1)' } };
const wrong = { language: 'python', files: { 'main.py': 'print(0)' } };
const ok = { status: 'ok', score: 1, ms: 1, cpu: 1, p95: 1, p99: 1, memory: 10 };
const accepted = (p) => p.cases.map(() => ok);

test('verify runs all reference cases and only official cases for the counterexample', () => {
  const calls = [];
  const summary = verify(problem, { ...reference, note: 'private' }, wrong, (p, src) => {
    calls.push(p.cases.map((c) => c.tier));
    assert.deepEqual(p.languages, ['python']);
    assert.deepEqual(src, { ...(calls.length === 1 ? reference : wrong), params: {} });
    return calls.length === 1 ? accepted(p) : [ok, { ...ok, status: 'wrong', diagnostic: 'private' }];
  });
  assert.deepEqual(calls, [cases.map((c) => c.tier), ['official', 'official']]);
  assert.match(summary, /6\/6.*正式 2.*泛化 1\n正式集第 2 点.*wrong/);
  assert.doesNotMatch(summary, /private|secret/);
  assert.match(verify(problem, reference, undefined, accepted), /未验证区分度/);
});

test('review distinguishes coverage from execution and warns about unavailable stages', () => {
  const html = coverageReview([cases[1]]);
  assert.match(html, /缺少样例、开发、终测、泛化集，无法运行开发测试，无法独立终测和归档/);
  assert.doesNotMatch(html, /private|secret/);
  assert.doesNotMatch(coverageReview(cases.slice(1)), /无法运行开发测试/);
  assert.match(coverageReview(cases), /未执行参考解/);
});

test('rejects malformed sources, incomplete packs and unsuitable targets before execution', () => {
  const check = (changes, bad, reason) =>
    assert.throws(
      () => verify({ ...problem, ...changes }, reference, bad, () => assert.fail('unexpected execution')),
      reason,
    );
  check({ cases: cases.slice(0, -2) }, undefined, /终测、泛化/);
  check({ cases: [cases[0]] }, undefined, /正式测试/);
  check({ languages: ['rust'] }, undefined, /不允许的语言/);
  check({ sdk: { python: { 'MAIN.py': 'private' } } }, undefined, /路径冲突/);
  check({}, { language: 'python', files: { 'other.py': 'private' } }, /缺少编译入口/);
  check({}, { ...wrong, params: { limit: 'private' } }, /错误解格式/);
  check({}, null, /错误解格式/);
  for (const changes of [
    { profile: 'other' },
    { policy: 'cloud' },
    { repeat: 2 },
    { steps: 2 },
    { timeMs: 30001 },
  ])
    check(changes, undefined, /本机验题/);
  assert.throws(() => verifyCommand([]), /verify/);
  assert.throws(() => verifyCommand(['a', 'b', 'c', 'd']), /verify/);
});

test('failure locates the original private case without echoing inputs, output or checker messages', () => {
  const run = () => [...Array(4).fill(ok), { ...ok, status: 'wrong', diagnostic: 'secret' }];
  assert.throws(() => verify(problem, reference, wrong, run), {
    message: '参考解未通过：题包第 5 点（终测）wrong',
  });
});

test('only an explicit wrong verdict counts, not a crash, timeout or accepted bad solution', () => {
  assert.throws(() => verify(problem, reference, wrong, accepted), /通过全部正式测试/);
  for (const status of ['timeout', 'compile', 'runtime', 'output', 'memory', 'infra']) {
    assert.throws(
      () =>
        verify(problem, reference, wrong, (p) => (p.cases.length === 2 ? [{ ...ok, status }] : accepted(p))),
      /未验证区分度/,
    );
  }
});

test('incomplete or invalid receipts and missing custom objectives cannot certify a pack', () => {
  for (const bad of [
    null,
    [],
    [ok],
    [...accepted(problem), ok],
    [{ ...ok, status: 'wrong' }, ok],
    [{ ...ok, score: NaN }],
  ]) {
    assert.throws(() => verify(problem, reference, undefined, () => bad), /回执无效或不完整/);
  }
  assert.throws(
    () =>
      verify(
        { ...problem, checker: 'private', objectives: { accuracy: 'max' } },
        reference,
        undefined,
        accepted,
      ),
    /评分指标不完整/,
  );
});
