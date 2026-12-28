// Real Chrome and Docker; isolated Worker bindings and deterministic proposals.
import assert from 'node:assert/strict';
import test from 'node:test';
import { drive } from '../tools/director.js';
import { responses } from '../tools/responses.js';
import { directorFixture } from './director-fixture.js';
import { judge } from './docker-judge.js';

test('two blind proposals → paired selection → handoff → manual final → archive', async (t) => {
  const { page, el, click, errors, admin, project, grant, client, origin } = await directorFixture(
    t,
    '接力验收',
  );
  const author = client((await grant('author')).token),
    director = client((await grant('director')).token),
    node = client((await grant('runner')).token);
  const a = await grant('agent', '甲'),
    b = await grant('agent', '乙');
  await grant('agent', '备选');
  const claim = () => node('claim', { environment: 'local-docker', profiles: ['standard'] });
  const draft = await author('draft', {
    project,
    problem: {
      code: 'SQUARES',
      title: '平方和',
      statement: '输出从 0 到 n-1 的整数平方和。',
      type: 'standard',
      cases: [
        { tier: 'sample', input: '5', expected: '30' },
        { tier: 'official', input: '1000000', expected: '333332833333500000' },
        { tier: 'final', input: '10', expected: '285' },
        { tier: 'general', input: '0', expected: '0' },
      ],
    },
  });
  const version = (await admin('publish', { id: draft.id, rev: draft.rev })).id;
  const arena = (await admin('arena', { version, title: '协作研发', sharing: 'collab', limit: 4 })).id;
  assert.equal(await claim(), null);
  await page.goto(origin + '/auth/login');
  await click('a');
  await click('a');
  await click('nav [data-id=research]');
  await click('[data-action=relay]');
  await click('#relay-add');
  assert.equal(await el('[name=agent2]').count(), 1);
  await click('#relay-remove');
  await el('[name=agent0]').selectOption(a.id);
  await el('[name=agent1]').selectOption(b.id);
  for (const [name, value] of Object.entries({
    model0: 'auto',
    model1: 'fixture-b',
    tokens: 300,
    callTokens: 100,
    micros: 300,
    callMicros: 100,
    limit: 3,
    retestLimit: 2,
  }))
    await el(`[name=${name}]`).fill(String(value));
  const fits = () =>
    page.evaluate(() =>
      ['html', 'dialog'].every((s) => {
        const root = document.querySelector(s);
        return root.scrollWidth <= root.clientWidth + 1;
      }),
    );
  await page.setViewportSize({ width: 390, height: 900 });
  assert.ok(await fits());
  await click('#save');
  await el('dialog').waitFor({ state: 'hidden' });
  await click('[data-action=researchcheck]');
  await el('#preflight').filter({ hasText: '原环境在线' }).waitFor();
  assert.match(await el('#preflight').innerText(), /可覆盖 3 轮/);
  assert.ok(await fits());
  await click('#close');
  await click('[data-action=task]');
  await el('dialog').filter({ hasText: '独立探索已结算 0/2' }).waitFor();
  const workspace = () => admin('workspace', { project });
  const read = async () => (await workspace()).tasks[0];
  const { id, relay } = await read();
  assert.equal(relay, true);
  const sources = [
    'n=int(input())\nprint(sum([i*i for i in range(n)]))',
    'n=int(input())\nprint(n*(n-1)*(2*n-1)//6)',
  ];
  const ids = [];
  const rates = {
    'gpt-6.3-astra': { input: 1_000_000, output: 2_000_000 },
    'fixture-b': { input: 2_000_000, output: 3_000_000 },
  };
  const reopen = async () => {
    await page.reload();
    await click('nav [data-id=research]');
    await click('[data-action=task]');
  };
  let calls = 0;
  const step = () =>
    drive(id, director, async (prompt) => {
      const i = calls++;
      if (!i) {
        await reopen();
        const pending = await el('dialog').innerText();
        assert.match(pending, /已回报 0 Token · 0 µUSD · 可用 200 Token · 200 µUSD/);
        assert.match(pending, /第 1 轮 · 甲 · 预留 100 Token · 100 µUSD · 等待提案回执/);
      }
      assert.equal(prompt.profile.id, [a.id, b.id, a.id][i]);
      assert.equal(prompt.independent, i < 2);
      assert.deepEqual(
        prompt.cases.map((c) => c.tier),
        ['sample'],
      );
      assert.doesNotMatch(JSON.stringify(prompt), /local-docker|333332833333500000|1000000|"token"/);
      if (i < 2) {
        assert.equal(prompt.relay, undefined);
        assert.deepEqual(prompt.references, []);
        assert.deepEqual(prompt.recent, []);
      } else {
        assert.equal(prompt.relay.parent, ids[1]);
        assert.equal(prompt.relay.outcome, 'faster');
        assert.equal(prompt.relay.wins, 4);
        const ref = prompt.references[0];
        assert.equal(ref.id, ids[1]);
        assert.equal(ref.source.files['main.py'], sources[1]);
        sources.push(ref.source.files['main.py'].replace('n*(n-1)*(2*n-1)', '(2*n**3-3*n*n+n)'));
      }
      const text = JSON.stringify({
        files: { 'main.py': sources[i] },
        parents: prompt.relay ? [prompt.relay.parent] : [],
        note: ['枚举', '闭式', '展开多项式'][i],
      });
      const input_tokens = i === 2 ? 12 : 10;
      return responses(
        prompt,
        async (path, body) => {
          if (path === '/v1/models') return { data: Object.keys(rates).map((id) => ({ id })) };
          assert.equal(body.model, i === 1 ? 'fixture-b' : 'gpt-6.3-astra');
          if (path === '/v1/responses/input_tokens') return { input_tokens };
          assert.equal(path, '/v1/responses');
          assert.deepEqual(JSON.parse(body.input), prompt);
          assert.equal(body.max_output_tokens, i === 1 ? 26 : i === 0 ? 45 : 44);
          return {
            model: body.model,
            status: 'completed',
            usage: { input_tokens, output_tokens: 10 },
            output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
          };
        },
        rates,
      );
    });
  async function execute(job, stage, index, source) {
    const work = await claim();
    assert.deepEqual(
      [work.job, work.stage, work.index, work.source.files['main.py']],
      [job, stage, index, source],
    );
    assert.equal(work.test.tier, stage === 'final' ? ['final', 'general'][index] : 'official');
    const report = await judge(work);
    assert.equal(report.status, 'ok', report.diagnostic);
    await node('result', { job, index, token: work.token, report });
  }
  for (const i of [0, 1, 2]) {
    const { job } = await step();
    ids.push(job);
    await execute(job, 'official', 0, sources[i]);
    if (!i) continue;
    assert.deepEqual(await step(), { state: 'waiting' });
    const pair = (await read()).screen.pending;
    assert.ok(pair);
    if (i === 1) {
      await click('#close');
      await click('[data-action=researchstatus]');
      await el('#research-status').filter({ hasText: '复测进度' }).waitFor();
      const detail = await el('#research-status').innerText();
      assert.match(detail, /指定复测节点/);
      assert.match(detail, /0 \/ 8/);
      assert.ok(await fits());
    }
    for (const [index, side] of [0, 1, 1, 0, 0, 1, 1, 0].entries())
      await execute(pair, 'experiment', index, sources[i - 1 + side]);
    t.diagnostic(JSON.stringify((await admin('experiment', { id: pair })).summary));
  }
  assert.deepEqual(await step(), { state: 'done', reason: 'retestLimit' });
  const task = await read();
  assert.deepEqual([calls, task.spentTokens, task.spentMicros, task.screen.used], [3, 62, 112, 2]);
  assert.deepEqual(
    task.usage.map((r) => [r.round, r.agent, r.meter.model, r.tokens, r.micros]),
    [
      [1, a.id, 'gpt-6.3-astra', 20, 30],
      [2, b.id, 'fixture-b', 20, 50],
      [3, a.id, 'gpt-6.3-astra', 22, 32],
    ],
  );
  assert.deepEqual((await admin('job', { id: ids[2] })).parents, [ids[1]]);
  const source = sources[ids.indexOf(task.screen.leader)];
  const board = () => admin('board', { id: arena });
  const standings = await board();
  assert.equal(standings.rows.length, 3);
  await reopen();
  const text = await el('dialog').innerText();
  assert.match(text, /已回报 62 Token · 112 µUSD · 可用 238 Token · 188 µUSD/);
  assert.match(text, /甲 · auto → gpt-6.3-astra · 2 次 · 42 Token · 62 µUSD/);
  assert.match(text, /乙 · fixture-b · 1 次 · 20 Token · 50 µUSD/);
  assert.match(text, /12 \/ 10/);
  assert.doesNotMatch(text, /等待提案回执/);
  assert.match(text, /接力 #2/);
  assert.match(text, /复测晋级/);
  assert.ok(await fits());
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.ok(await fits());
  await el('[data-action=retestDetail]').first().click();
  await el('#retest-detail').filter({ hasText: '候选更快 4/4 轮' }).waitFor();
  await click('#close');
  await click('[data-action=task]');
  await click('dialog [data-action=final]');
  await click('#save');
  await el('dialog').waitFor({ state: 'hidden' });
  const final = (await workspace()).jobs.find((j) => j.stage === 'final');
  for (const i of [0, 1]) await execute(final.id, 'final', i, source);
  const archive = await admin('archive', { id: final.id });
  const pkg = await admin('export', { id: archive.id });
  assert.deepEqual([pkg.manifest.validation.final.score, pkg.manifest.validation.general.score], [1, 1]);
  assert.equal(pkg.source.files['main.py'], source);
  assert.deepEqual(await board(), standings);
  assert.deepEqual(errors, []);
});
