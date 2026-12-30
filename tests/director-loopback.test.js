import { unit, simulate } from './orch-fixture.js';
// In-process transport only: real director/Worker protocol, synthetic model and Runner.
import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../server/index.js';
import { check, drive } from '../tools/director.js';
import { setup } from './database.js';

const forge = 'https://forge.invalid',
  gateway = 'https://gateway.invalid';
const model = 'gpt-6.3-astra';
const files = (i) => ({ 'main.py': '# candidate ' + i + '\nprint(int(input()) * 2)' });
const routes = ['/v1/models', '/v1/responses/input_tokens', '/v1/responses'];

async function fixture(t, { lose, models = ['gpt-6.1-sol', model], ...overrides } = {}) {
  // Block all network access, including any unexpected request during fixture setup.
  let transport;
  t.mock.method(globalThis, 'fetch', (...args) => {
    assert(transport, 'unexpected fetch during setup');
    return transport(...args);
  });
  const { db, env } = setup(t),
    objects = new Map();
  env.FORGE_ADMIN_KEY = 'fixture-admin-'.repeat(4);
  env.STORE = {
    put: (key, value) => objects.set(key, value),
    get: (key) => (objects.has(key) ? { text: () => objects.get(key) } : null),
  };
  let clock = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => clock++);
  const request = (key, op, data) =>
    new Request(forge + '/api/' + op, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify(data),
    });
  const client = (key) => async (op, data) => {
    const res = await worker.fetch(request(key, op, data), env);
    assert.equal(res.status, 200, op);
    return res.json();
  };
  const admin = client(env.FORGE_ADMIN_KEY);
  const project = (await admin('project', { name: 'director fixture', language: 'python' })).id;
  const grant = (role, name = role) => admin('access', { project, role, name });
  const director = await grant('director'),
    unitId = await unit(db, project, 'Local');
  const agents = [];
  for (const strategy of ['left', 'right']) {
    const { id } = await grant('agent', strategy);
    agents.push({ id, model: 'auto', strategy });
  }
  const cases = ['sample', 'dev', 'official', 'final', 'general'].map((tier, i) => ({
    tier,
    input: i < 2 ? String(i) : 'hidden-input-' + i,
  }));
  const draft = await admin('draft', {
    project,
    problem: {
      code: 'DOUBLE',
      title: 'Double',
      statement: 'Double the input.',
      type: 'optimization',
      cases,
      checker: 'hidden-checker',
    },
  });
  const version = (await admin('publish', { id: draft.id, rev: draft.rev })).id;
  const arena = (await admin('arena', { version, title: 'Collaboration', sharing: 'collab' })).id;
  const { id } = await admin('research', {
    arena,
    agents,
    language: 'python',
    strategy: 'agent',
    independentRounds: 2,
    minutes: 30,
    limit: 5,
    tokens: 225,
    micros: 300,
    callTokens: 45,
    callMicros: 60,
    ...overrides,
  });

  // Replace the entire environment for this test, never copy account configuration.
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = {
    FORGE_URL: forge,
    FORGE_KEY: director.token,
    FORGE_PROVIDER: 'responses',
    FORGE_ALLOW_RESEARCH: 'yes',
    FORGE_RESEARCH_URL: gateway,
    FORGE_RESEARCH_KEY: 'fixture-gateway-key',
    FORGE_RATES: JSON.stringify({ [model]: { input: 1_000_000, output: 2_000_000 } }),
  };
  const calls = [],
    prompts = [],
    proposals = [];
  let ticket, counted;
  transport = async (url, init) => {
    const { origin, pathname } = new URL(url);
    assert(url === origin + pathname);
    assert.equal(init.redirect, 'error');
    if (origin === forge) {
      assert(['/api/tick', '/api/proposal', '/api/researchcheck'].includes(pathname));
      assert(init.headers.Authorization === 'Bearer ' + director.token);
      const res = await worker.fetch(new Request(url, init), env);
      assert.equal(res.status, 200, pathname);
      if (pathname === '/api/researchcheck') return res;
      if (pathname === '/api/tick') {
        const turn = await res.clone().json();
        if (turn.state === 'generate') ticket = turn.token;
      } else {
        const proposal = JSON.parse(init.body);
        assert(ticket && proposal.token === ticket);
        proposals.push(proposal.parents);
        if (lose === 'proposal') throw Error('lost proposal receipt');
      }
      return res;
    }
    assert.equal(origin, gateway);
    assert.equal(pathname, routes[calls.length % 3]);
    assert.equal(init.method, pathname === routes[0] ? 'GET' : 'POST');
    assert(init.headers.Authorization === 'Bearer fixture-gateway-key');
    calls.push(pathname);
    if (pathname === routes[0]) {
      assert(init.body === undefined);
      return Response.json({ data: models.map((id) => ({ id })) });
    }
    for (const value of [ticket, director.token, env.FORGE_ADMIN_KEY, 'hidden-', 'fixture-gateway-key']) {
      assert(value && !init.body.includes(value), 'private field reached model');
    }
    const body = JSON.parse(init.body);
    assert.equal(body.model, model);
    if (pathname === routes[1]) {
      counted = body.input;
      return Response.json({ input_tokens: 10 });
    }
    assert.equal(body.input, counted);
    assert.equal(body.store, false);
    assert.equal(body.max_output_tokens, 25);
    const prompt = JSON.parse(body.input),
      i = prompts.length;
    prompts.push(prompt);
    if (lose === 'generation') throw Error('lost generation receipt');
    const parents = prompt.references.slice(0, 2).map((r) => r.id);
    const text = JSON.stringify({ files: files(i), note: 'round ' + i, parents });
    return Response.json({
      status: 'completed',
      usage: { input_tokens: 10, output_tokens: 20 },
      output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
    });
  };

  const node = (op, x) => simulate(db, unitId, op, x);
  async function score(job, tier, value, status = 'ok') {
    const task = await node('claim', { environment: 'synthetic', profiles: ['standard'] });
    assert.equal(task.job, job);
    assert.equal(task.test.tier, tier);
    assert.equal(task.problem.checker, 'hidden-checker');
    assert.deepEqual(task.source.files, files(prompts.length - 1));
    const report = {
      status,
      score: value,
      ms: 3,
      cpu: 2,
      memory: 32,
      p95: 3,
      p99: 3,
      diagnostic: 'hidden-diagnostic',
    };
    await node('result', { job, index: task.index, token: task.token, report });
  }
  const saved = async () => (await admin('workspace', { project })).tasks[0];
  return {
    admin,
    arena,
    id,
    agents,
    calls,
    prompts,
    proposals,
    score,
    saved,
    next: () => drive(id),
    expire: () => {
      clock += 601_000;
    },
  };
}

test('read-only check resolves the roster once, without a ticket or prompt', async (t) => {
  const f = await fixture(t),
    before = await f.saved();
  const report = await check(f.id);
  assert.deepEqual(report.issues, []);
  assert.equal(report.next, 0);
  assert.deepEqual(
    report.slots.map((x) => x.selection.model),
    [model, model],
  );
  assert.equal(report.slots[0].selection.rate.output, 2000000);
  for (const value of [
    process.env.FORGE_KEY,
    process.env.FORGE_RESEARCH_KEY,
    f.agents[0].id,
    'Double the input',
    'hidden-',
  ])
    assert(!JSON.stringify(report).includes(value));
  assert.deepEqual(await f.saved(), before);
  await f.admin('pause', { id: f.id });
  assert.deepEqual((await check(f.id)).issues, ['任务已暂停']);
  assert.deepEqual(f.calls, [routes[0]]);
});

test('default service check makes no provider request or model availability claim', async (t) => {
  const f = await fixture(t),
    before = await f.saved();
  delete process.env.FORGE_PROVIDER;
  const report = await check(f.id);
  assert.match(report.slots[0].selection.status, /未验证/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.saved(), before);
});

for (const [env, reason, reads] of [
  [{ FORGE_ALLOW_RESEARCH: 'no' }, /未授权/, 0],
  [{ FORGE_PROVIDER: 'respones' }, /FORGE_PROVIDER/, 0],
  [{ FORGE_RESEARCH_URL: forge }, /单独配置/, 0],
  [{ FORGE_RATES: 'private-invalid' }, /^Error: FORGE_RATES 需要 JSON 费率表$/, 0],
  [{ FORGE_RATES: '{}' }, /缺少所选模型的费率/, 1],
  [{ FORGE_RATES: JSON.stringify({ [model]: { input: 1, output: 0 } }) }, /费率无效/, 1],
  [{ FORGE_RATES: JSON.stringify({ [model]: { input: 0, output: 4000000 } }) }, /单轮预算/, 1],
])
  test(`director rejects ${reason} before reserving`, async (t) => {
    const f = await fixture(t),
      before = await f.saved();
    Object.assign(process.env, env);
    await assert.rejects(f.next, reason);
    assert.deepEqual(f.calls, routes.slice(0, reads));
    assert.deepEqual(await f.saved(), before);
  });

test('an empty catalog does not trigger a probe or reserve a ticket', async (t) => {
  const f = await fixture(t, { models: [] }),
    before = await f.saved();
  await assert.rejects(f.next, /模型目录/);
  assert.deepEqual(f.calls, [routes[0]]);
  assert.deepEqual(await f.saved(), before);
});

test('a failed next-round preflight settles the previous result exactly once and can resume', async (t) => {
  const f = await fixture(t);
  await f.score((await f.next()).job, 'official', 1);
  process.env.FORGE_ALLOW_RESEARCH = 'no';
  await assert.rejects(f.next, /未授权/);
  const saved = await f.saved();
  assert.deepEqual([saved.history.length, saved.spentTokens, saved.spentMicros], [1, 30, 50]);
  assert.equal(saved.reservation, undefined);
  await assert.rejects(f.next, /未授权/);
  assert.deepEqual(await f.saved(), saved);
  process.env.FORGE_ALLOW_RESEARCH = 'yes';
  await f.next();
  assert.deepEqual(f.calls, routes.concat(routes));
  assert.equal(f.prompts[1].profile.id, f.agents[1].id);
});

test('director: independent feedback, two-parent collaboration, final and generalization', async (t) => {
  const f = await fixture(t),
    jobs = [];
  for (let i = 0; i < 5; i++) {
    const { job } = await f.next();
    const p = f.prompts[i];
    assert.deepEqual(p.profile, f.agents[i % 2]);
    assert.equal(p.independent, i < 4);
    assert.equal(p.statement, 'Double the input.');
    assert.deepEqual(
      p.cases.map((c) => c.tier),
      ['sample', 'dev'],
    );
    assert(
      !(
        'token' in p ||
        'checker' in p ||
        'state' in p ||
        'reservation' in p ||
        'usage' in p ||
        'meterVersion' in p
      ),
    );
    const own = jobs.flatMap((id, j) => (j % 2 === i % 2 ? [j] : []));
    assert.deepEqual(
      p.recent.map((r) => [r.id, r.note, r.scores.score]),
      own.map((j) => [jobs[j], 'round ' + j, j + 1]),
    );
    const refs = i === 4 ? [3, 2, 1] : own;
    assert.deepEqual(
      p.references.map((r) => [r.id, r.forkable, r.source.files]),
      refs.map((j) => [jobs[j], true, files(j)]),
    );
    const parents = refs.slice(0, 2).map((j) => jobs[j]);
    assert.deepEqual(f.proposals[i], parents);
    assert.deepEqual(await f.next(), { state: 'waiting' });
    assert.equal(f.calls.length, (i + 1) * 3);
    await f.score(job, 'official', i + 1);
    const row = await f.admin('job', { id: job });
    assert.equal(row.owner, p.profile.id);
    assert.deepEqual(row.parents, parents);
    jobs.push(job);
  }
  assert.deepEqual(await f.next(), { state: 'done', reason: 'limit' });
  const saved = await f.saved();
  assert.deepEqual([saved.spentTokens, saved.spentMicros, saved.analysis.best.id], [150, 250, jobs[4]]);
  assert.equal(saved.reservation, undefined);
  assert.deepEqual(
    saved.usage,
    jobs.map((_, i) => ({
      round: i + 1,
      agent: f.agents[i % 2].id,
      tokens: 30,
      micros: 50,
      meter: { model, inputTokens: 10, outputTokens: 20, rate: { input: 1_000_000, output: 2_000_000 } },
    })),
  );
  assert.deepEqual(
    new Set((await f.admin('lineage', { id: jobs[4] })).nodes.map((n) => n.id)),
    new Set(jobs),
  );
  const final = await f.admin('final', { id: saved.analysis.best.id });
  await f.score(final.id, 'final', 6);
  await f.score(final.id, 'general', 7);
  const archive = await f.admin('archive', { id: final.id });
  const { manifest, source } = await f.admin('export', { id: archive.id });
  assert.deepEqual([manifest.validation.final.score, manifest.validation.general.score], [6, 7]);
  assert.deepEqual(source.files, files(4));
  assert.equal(f.calls.length, 15);
});

test('director: failure repair is opt-in, private to the originating agent and bounded', async (t) => {
  const f = await fixture(t, { repairFailures: true, independentRounds: 0, limit: 6, micros: 360 }),
    jobs = [];
  for (const status of ['ok', 'ok', 'ok', 'wrong', 'ok']) {
    const { job } = await f.next();
    jobs.push(job);
    await f.score(job, 'official', status === 'ok' ? jobs.length : 0, status);
  }
  assert(!JSON.stringify(f.prompts[4]).includes('candidate 3'));
  const { job } = await f.next();
  const { references, recent } = f.prompts[5];
  assert.deepEqual(
    references.map((r) => r.id),
    [jobs[4], jobs[2], jobs[3]],
  );
  assert.deepEqual(references[2], {
    id: jobs[3],
    forkable: true,
    failure: 'wrong',
    source: { language: 'python', files: files(3), params: {} },
  });
  assert.equal(recent.at(-1).failure, 'wrong');
  await f.score(job, 'official', 6);
  assert.deepEqual(await f.next(), { state: 'done', reason: 'limit' });
});

test('director: failed attempts are not references by default or best candidates, and consume patience', async (t) => {
  const f = await fixture(t, { patience: 3 });
  for (let i = 0; i < 4; i++) {
    const { job } = await f.next();
    assert.deepEqual(f.prompts[i].references, []);
    await f.score(job, 'official', 0, 'compile');
  }
  assert.equal(f.prompts[2].recent[0].failure, 'compile');
  assert.deepEqual(await f.next(), { state: 'done', reason: 'plateau' });
  const { analysis } = await f.saved();
  assert.equal(analysis.best, null);
  assert.deepEqual(analysis.pareto, []);
  assert.equal(analysis.stale, 3);
});

test('director: independent repair records its parent without sharing a failed peer', async (t) => {
  const f = await fixture(t, { repairFailures: true });
  const a = (await f.next()).job;
  await f.score(a, 'official', 0, 'runtime');
  const b = (await f.next()).job;
  await f.score(b, 'official', 0, 'compile');
  const fixed = (await f.next()).job;
  assert.deepEqual(f.proposals[2], [a]);
  assert.equal(f.prompts[2].references[0].failure, 'runtime');
  assert(!JSON.stringify(f.prompts[2]).includes('candidate 1'));
  assert.deepEqual((await f.admin('job', { id: fixed })).parents, [a]);
  await f.score(fixed, 'official', 1);
  await f.score((await f.next()).job, 'official', 0, 'wrong');
  await f.next();
  assert.deepEqual(f.proposals[4], [fixed]);
});

test('director: infrastructure failures never send code for repair', async (t) => {
  const f = await fixture(t, { repairFailures: true });
  const first = (await f.next()).job;
  for (let i = 0; i < 3; i++) await f.score(first, 'official', 0, 'infra');
  await f.score((await f.next()).job, 'official', 1);
  await f.next();
  assert.equal(f.prompts[2].recent[0].failure, 'infra');
  assert.deepEqual(f.prompts[2].references, []);
});

test('director: no generation when the next reservation would exceed the budget', async (t) => {
  const f = await fixture(t, { micros: 60 });
  await f.score((await f.next()).job, 'official', 1);
  assert.deepEqual(await f.next(), { state: 'done', reason: 'budget' });
  const saved = await f.saved();
  assert.deepEqual([saved.spentTokens, saved.spentMicros], [30, 50]);
  assert.deepEqual(f.calls, routes);
});

test('director: lost generation keeps the reservation and expires unknown without replay', async (t) => {
  const f = await fixture(t, { lose: 'generation' });
  await assert.rejects(f.next, /lost generation receipt/);
  assert.deepEqual(await f.next(), { state: 'inflight' });
  const held = await f.saved();
  assert.deepEqual((await check(f.id)).issues, ['已有在途生成许可']);
  assert.equal(held.ticket, undefined);
  assert.equal(held.usage, undefined);
  assert.deepEqual(Object.keys(held.reservation).sort(), ['agent', 'micros', 'tokens', 'until']);
  assert.ok(held.reservation.until > Date.now());
  await f.admin('pause', { id: f.id });
  assert.deepEqual((await f.saved()).reservation, held.reservation);
  await f.admin('resume', { id: f.id });
  f.expire();
  assert.deepEqual(await f.next(), { state: 'done', reason: 'unknown' });
  const saved = await f.saved();
  assert.deepEqual([saved.spentTokens, saved.spentMicros, saved.jobs], [45, 60, []]);
  assert.deepEqual(saved.reservation, { agent: f.agents[0].id, tokens: 45, micros: 60 });
  assert.deepEqual(f.calls, routes);
  assert.deepEqual(f.proposals, []);
});

for (const terminal of ['deadline', 'freeze', 'stop']) {
  test('director: ' + terminal + ' preserves uncertainty about a reserved generation', async (t) => {
    const f = await fixture(t, { lose: 'generation', minutes: 1 });
    await assert.rejects(f.next, /lost generation receipt/);
    if (terminal === 'deadline') f.expire();
    else if (terminal === 'freeze') await f.admin('freeze', { id: f.arena });
    else await f.admin('stop', { id: f.id });
    if (terminal !== 'stop') assert.deepEqual(await f.next(), { state: 'done', reason: 'unknown' });
    const saved = await f.saved();
    assert.equal(saved.state, terminal === 'stop' ? 'cancelled' : 'done');
    assert.equal(saved.reason, 'unknown');
    assert.deepEqual(saved.reservation, { agent: f.agents[0].id, tokens: 45, micros: 60 });
    assert.deepEqual([saved.spentTokens, saved.spentMicros, saved.jobs], [45, 60, []]);
    assert.deepEqual(f.calls, routes);
  });
}

test('director: deadline without an outstanding call remains a normal stop', async (t) => {
  const f = await fixture(t, { minutes: 1 });
  f.expire();
  assert.deepEqual(await f.next(), { state: 'done', reason: 'deadline' });
  assert.deepEqual(f.calls, []);
});

test('director: lost proposal receipt does not enqueue or bill twice', async (t) => {
  const f = await fixture(t, { lose: 'proposal', limit: 1 });
  await assert.rejects(f.next, /lost proposal receipt/);
  assert.deepEqual(await f.next(), { state: 'waiting' });
  const saved = await f.saved();
  assert.deepEqual([saved.spentTokens, saved.spentMicros, saved.jobs.length], [30, 50, 1]);
  assert.equal(saved.usage.length, 1);
  assert.equal(saved.reservation, undefined);
  await f.score(saved.jobs[0], 'official', 1);
  assert.deepEqual(await f.next(), { state: 'done', reason: 'limit' });
  assert.deepEqual(f.calls, routes);
  assert.equal(f.proposals.length, 1);
});
