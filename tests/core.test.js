import test from 'node:test';
import assert from 'node:assert/strict';
import { board, summarize } from '../server/score.js';
import { compatible, casesFor, matchingProfile } from '../server/scheduler.js';
test('offline dependency inventory must match exactly', () => {
  const req = { profile: 'data', dependencies: ['lib@1'] };
  for (const deps of [[], ['lib@2'], ['lib@1', 'extra']])
    assert(!matchingProfile(req, { profiles: ['data'], dependencies: { data: deps } }));
  assert(matchingProfile(req, { profiles: ['data'], dependencies: { data: ['lib@1'] } }));
});
import { canRead } from '../server/arena.js';
import { select, analyze, frontier, trial } from '../server/optimizer.js';
import { responses } from '../tools/responses.js';
import { submission, problem } from '../server/schema.js';
import { decide } from '../server/cloud.js';
import { execute } from '../tools/cloud.js';
import { endpoint } from '../tools/client.js';
import { drive } from '../tools/director.js';
import { id } from '../server/db.js';
import { assemble } from '../tools/project.js';
test('authored directory includes only declared assets and separates SDK and solution', () => {
  const p = assemble('examples/project', 'pack');
  assert.equal(p.cases.length, 5);
  assert.deepEqual(Object.keys(p.sdk.python), ['main.py']);
  const sub = assemble('examples/project', 'solution');
  assert.deepEqual(Object.keys(sub.files), ['solution.py']);
  assert.equal(sub.stage, 'dev');
});
const p = {
  code: 'A',
  title: '标题',
  type: 'standard',
  statement: 'read',
  cases: [{ tier: 'official', input: '1', expected: '1' }],
};
test('publication requires official coverage, answers and explicit benchmark hardware', () => {
  assert.equal(problem.parse(p).public, false);
  for (const patch of [
    { cases: [] },
    { type: 'benchmark' },
    { type: 'interactive' },
    { policy: 'dedicated' },
    { dependencies: ['n'] },
  ])
    assert.throws(() => problem.parse({ ...p, ...patch }));
});
test('reject unsafe filenames, conflicting case and unknown fields', () => {
  for (const f of ['../x', 'a/../main.py', '/tmp/a', 'a:stream', 'NUL.py', 'a\\b', 'x/CON'])
    assert.throws(() => submission.parse({ arena: id(), files: { [f]: 'x' }, language: 'python' }));
  assert.throws(() => submission.parse({ arena: id(), language: 'cpp', files: { A: '', a: '' } }));
  assert.throws(() =>
    submission.parse({ arena: id(), files: { a: '' }, language: 'python', owner: 'admin' }),
  );
});
test('weighted metrics and group scores are finite', () => {
  const row = { score: 5, ms: 3, memory: 2, cpu: 3, p95: 3, p99: 3, metrics: { hits: 1 } };
  const cases = [
    { group: 'one', weight: 2 },
    { group: 'two', weight: 1 },
  ];
  const result = summarize(cases, [row, { ...row, score: 2, memory: 6 }], { hits: 'max' });
  assert.equal(result.scores.score, 4);
  assert.equal(result.scores.memory, 6);
  assert.equal(result.groups.two, 2);
  assert.throws(() => summarize(cases, [row, row], { missing: 'min' }));
});
test('Pareto respects direction, retains ties and excludes dev or failed jobs', () => {
  const jobs = [
    [10, 9],
    [9, 2],
    [8, 8],
    [10, 9],
    [20, 1],
    [60, 1],
  ].map(([score, ms], i) => ({
    id: i,
    scores: { score, ms },
    stage: i === 5 ? 'dev' : 'official',
    state: i === 4 ? 'failed' : 'done',
  }));
  const b = board(jobs, { score: 'max', ms: 'min' });
  assert.deepEqual(b.pareto, [0, 3, 1]);
  assert.equal(b.ranks.ms[0], 1);
});
test('private, delayed, collaborative and cross-project source boundaries', () => {
  const j = { owner: 'a', scope: 'p', stage: 'official' },
    u = { role: 'agent', scope: 'p', id: 'b' };
  assert(!canRead(j, u, { sharing: 'private' }));
  assert(canRead(j, u, { sharing: 'delayed', end: 1 }));
  assert(!canRead(j, u, { sharing: 'delayed', end: Date.now() + 1000 }));
  assert(!canRead(j, { ...u, scope: 'q' }, { sharing: 'collab' }));
  assert(canRead(j, u, { sharing: 'collab' }));
});
test('runner trust, memory, profile and project gates', () => {
  const node = {
    id: 'n',
    role: 'runner',
    scope: 'p',
    types: ['standard'],
    languages: ['python'],
    profiles: ['standard'],
    memoryMB: 512,
    trusted: true,
  };
  const job = { scope: 'p', stage: 'official', language: 'python', requirements: problem.parse(p) };
  assert(compatible(job, node));
  assert(
    !compatible(
      { ...job, stage: 'dev', requirements: { ...job.requirements, privateChecker: false } },
      { ...node, trusted: false },
    ),
  );
  for (const change of [
    { scope: 'other' },
    { revoked: true },
    { trusted: false },
    { languages: [] },
    { memoryMB: 64 },
    { profiles: [] },
  ])
    assert(!compatible(job, { ...node, ...change }));
  assert.equal(casesFor(p, 'dev').length, 0);
});
test('multi-seed utility and Pareto preserve tradeoffs and exclude failed trials', () => {
  const task = { weights: { score: 0.75, ms: 0.25 }, directions: { score: 'max', ms: 'min' } };
  const row = (id, score, ms, state = 'done') => ({ id, scores: { score, ms }, state, params: {} });
  const slow = trial([row('slow', 12, 10), row('repeat', 8, 6)], task);
  assert.equal(slow.value, 5.5);
  const history = [
    slow,
    trial([row('fast', 9, 1)], task),
    trial([row('worse', 6, 2)], task),
    trial([row('invalid', 12, 0, 'failed')], task),
  ];
  assert.deepEqual(frontier(history, task.directions), ['slow', 'fast']);
});
for (const strategy of ['bayes', 'grid', 'random', 'evolution', 'ablation'])
  test(strategy + ' search terminates without duplicates', () => {
    const space = { x: [1, 2, 3], y: [-1, 0, 1] },
      history = [];
    for (let i = 0; i < 12; i++) {
      const params = select(space, strategy, history);
      if (!params) break;
      history.push({ params, value: params.x + params.y });
    }
    assert.equal(history.length, strategy === 'ablation' ? 5 : 9);
    assert.equal(analyze(history, space).sensitivity.x.length, 3);
  });
test('budget is reserved before start, expired leases stop, unknown never replays', () => {
  const vm = { phase: 'stopped', maxSeconds: 10, reserveMicros: 20 },
    pool = {
      expires: 20000,
      budgetMicros: 50,
      creditMicros: 30,
      spent: 10,
      statement: { validUntil: 20000, balanceMicros: 30, billedMicros: 0, reservedAt: 0 },
    };
  assert.equal(decide({ ...pool, statement: undefined }, vm, 10, true, false), null);
  assert.equal(decide({ ...pool, needsReceipt: true }, vm, 10, true, false), null);
  assert.equal(decide(pool, vm, 10, true, false), 'start');
  assert.equal(decide({ ...pool, spent: 11 }, vm, 10, true, false), null);
  assert.equal(decide(pool, { ...vm, phase: 'running' }, 20001, false, true), 'stop');
  assert.equal(decide(pool, { ...vm, phase: 'unknown' }, 1, true, false), null);
  assert.equal(decide({ ...pool, paused: true }, vm, 10, true, false), null);
  assert.equal(decide({ ...pool, paused: true }, { ...vm, phase: 'running' }, 10, true, true), 'stop');
});
test('cloud driver refuses mismatched labels and missing automatic stop', async () => {
  let writes = 0;
  const vm = { action: 'start', node: 'node', instanceId: '42', maxSeconds: 30 };
  for (const labels of [{}, { 'forge-runner': 'node' }])
    await assert.rejects(() =>
      execute(vm, async (path) => {
        if (path) writes++;
        return { id: '42', labels, status: 'TERMINATED' };
      }),
    );
  assert.equal(writes, 0);
});
test('director never forwards its ticket to research service', async () => {
  const seen = [];
  await drive(
    'x',
    async (op, data) => {
      seen.push(op);
      return { state: 'generate', token: 'secret', profile: {} };
    },
    async (x) => {
      assert(!('token' in x));
      return { files: {}, micros: 1, tokens: 1 };
    },
  );
  assert.deepEqual(seen, ['tick', 'proposal']);
});
test('client refuses plain HTTP and embedded credentials', () => {
  assert.equal(endpoint('production'), 'https://forge.aiaimimi.com');
  assert.equal(endpoint(), 'http://127.0.0.1:8791');
  for (const url of ['http://example.org', 'https://x:y@host', 'file:///tmp/x'])
    assert.throws(() => endpoint(url));
});
test('model catalog order, token accounting, no calls outside budget', async () => {
  const calls = [];
  const call = async (path, body) => {
    calls.push(path);
    if (path === '/v1/models') return { data: [{ id: 'gpt-6-astra' }, { id: 'gpt-6.1-sol' }] };
    if (path.endsWith('input_tokens')) return { input_tokens: 10 };
    assert.equal(body.model, 'gpt-6.1-sol');
    assert.equal(body.max_output_tokens, 20);
    return {
      status: 'completed',
      usage: { input_tokens: 10, output_tokens: 18 },
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: JSON.stringify({ files: { 'main.py': 'print(1)' }, parents: [], note: 'variant' }),
            },
          ],
        },
      ],
    };
  };
  const prices = { 'gpt-6.1-sol': { input: 1000000, output: 2000000 } };
  const prompt = { profile: { model: 'auto' }, maxTokens: 40, maxMicros: 50, references: [] };
  const result = await responses(prompt, call, prices);
  assert.equal(result.tokens, 28);
  assert.equal(result.micros, 46);
  await assert.rejects(() => responses({ ...prompt, maxMicros: 1 }, call, prices));
  assert.equal(calls.filter((x) => x === '/v1/responses').length, 1);
  const parent = crypto.randomUUID();
  await assert.rejects(
    responses({ ...prompt, relay: { parent }, references: [{ id: parent, forkable: true }] }, call, prices),
    /接力提案未引用指定基准/,
  );
});

test('large authorized values never round the output allowance up or the charge down', async () => {
  const limit = Number.MAX_SAFE_INTEGER;
  const prompt = { profile: { model: 'fixture' }, maxTokens: limit, maxMicros: limit, references: [] };
  const rates = { fixture: { input: 0, output: 1_000_004 } };
  const allowed = 9_007_163_226_088_086;
  const call = async (path, body) => {
    if (path === '/v1/models') return { data: [{ id: 'fixture' }] };
    if (path.endsWith('input_tokens')) return { input_tokens: 1 };
    assert.equal(body.max_output_tokens, allowed);
    const text = JSON.stringify({ files: { 'main.py': 'pass' }, parents: [], note: '' });
    return {
      status: 'completed',
      usage: { input_tokens: 1, output_tokens: allowed },
      output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
    };
  };
  assert.equal((await responses(prompt, call, rates)).micros, limit);
});
