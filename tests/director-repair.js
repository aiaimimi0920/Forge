// Offline integration: actual Worker, director and Docker judge, deterministic proposals.
import assert from 'node:assert/strict';
import test from 'node:test';
import { drive } from '../tools/director.js';
import { directorFixture } from './director-fixture.js';
import { judge } from './docker-judge.js';

test('private draft → wrong → repair from own source → board → final and generalization', async (t) => {
  const { page, el, click, errors, admin, project, grant, client, origin } = await directorFixture(
    t,
    '本机修正验收',
  );
  const author = client((await grant('author')).token),
    director = client((await grant('director')).token),
    node = client((await grant('runner', '本机验收节点')).token),
    agent = await grant('agent');
  const cases = ['sample', 'dev', 'official', 'final', 'general'].map((tier, i) => {
    const n = [5, -3, -19371, 43781, -32811][i];
    return { tier, input: String(n), expected: String(2 * n) };
  });
  const draft = await author('draft', {
    project,
    problem: { code: 'DOUBLE', title: '两倍', statement: '输出所给整数的两倍。', type: 'standard', cases },
  });
  const version = (await admin('publish', { id: draft.id, rev: draft.rev })).id;
  const arena = (await admin('arena', { version, title: '修正验收' })).id;
  await page.goto(origin + '/auth/login');
  await click('a');
  await click('a');
  await click('nav [data-id=research]');
  await click('[data-action=research]');
  assert.equal(await el('dialog [name=repairFailures]').inputValue(), 'off');
  await el('dialog [name=repairFailures]').selectOption('on');
  await el('dialog [name=config]').fill(
    JSON.stringify({
      agents: [{ id: agent.id, strategy: 'fixture', model: 'fixture' }],
      limit: 2,
      minutes: 5,
      tokens: 200,
      micros: 2,
      callTokens: 100,
      callMicros: 1,
    }),
  );
  await click('#save');
  await click('[data-action=researchcheck]');
  const panel = el('#preflight');
  await panel.filter({ hasText: '当前轮次满足服务端条件' }).waitFor();
  const [before] = (await admin('workspace', { project })).tasks;
  assert.equal(await panel.locator('pre').textContent(), `node tools/director.js ${before.id} --check`);
  assert.match(await panel.innerText(), /可覆盖 2 轮/);
  assert.match(await panel.innerText(), /下一位/);
  await admin('pause', { id: before.id });
  await click('#preflight [data-action=researchcheck]');
  await panel.filter({ hasText: '任务已暂停' }).waitFor();
  await admin('resume', { id: before.id });
  await click('#close');
  await click('[data-action=task]');
  await el('dialog').filter({ hasText: '尚无提交' }).waitFor();
  // Keep the modal open to suspend browser polling during Docker calls.
  const [{ id, repairFailures }] = (await admin('workspace', { project })).tasks;
  assert.equal(repairFailures, true);
  let run = crypto.randomUUID();
  const session = (action) => director('directorsession', { id, run, action });
  await session('start');
  const showStatus = async (phase) => {
    await click('#close');
    await click('[data-action=researchstatus]');
    const status = el('#research-status');
    await status.filter({ hasText: phase }).waitFor();
    return status.innerText();
  };
  assert.match(await showStatus('Director 在线'), /最后心跳/);
  async function evaluate(job, tier, status) {
    const task = await node('claim', { environment: 'local-docker', profiles: ['standard'] });
    assert.equal(task.job, job);
    assert.equal(task.test.tier, tier);
    if (tier === 'official' && status === 'wrong') {
      const detail = await showStatus('最近提交');
      assert.match(detail, /本机验收节点/);
      assert.match(detail, /执行中/);
    }
    const report = await judge(task);
    assert.equal(report.status, status, report.diagnostic);
    await node('result', { job, index: task.index, token: task.token, report });
  }
  const wrong = 'n=int(input())\nprint(abs(n)*2)';
  let calls = 0;
  const step = () =>
    drive(
      id,
      (op, data) => director(op, op === 'tick' ? { ...data, run } : data),
      async (prompt) => {
        calls++;
        if (calls === 1) assert.match(await showStatus('等待生成回执'), /切勿重复调用模型/);
        assert(!('token' in prompt || 'checker' in prompt));
        assert.deepEqual(
          prompt.cases.map((c) => c.tier),
          ['sample', 'dev'],
        );
        for (const c of cases.slice(2)) {
          assert(!JSON.stringify(prompt).includes(JSON.stringify(c.input)));
          assert(!JSON.stringify(prompt).includes(JSON.stringify(c.expected)));
        }
        assert(!JSON.stringify(prompt).includes('actual:'));
        const proposal = (source, note, parents) => ({
          files: { 'main.py': source },
          note,
          parents,
          tokens: 50,
          micros: 1,
        });
        if (calls === 1) return proposal(wrong, '绝对值', []);
        assert.equal(calls, 2);
        const [ref] = prompt.references;
        assert.equal(ref.failure, 'wrong');
        assert.equal(ref.forkable, true);
        assert.equal(ref.id, prompt.recent.at(-1).id);
        assert.equal(ref.source.files['main.py'], wrong);
        return proposal(ref.source.files['main.py'].replace('abs(n)', 'n'), '保留符号', [ref.id]);
      },
    );
  const first = (await step()).job;
  assert.deepEqual(await step(), { state: 'waiting' });
  await session('failed');
  await click('#close');
  await el('main [role=status]').filter({ hasText: '1 个任务需要关注' }).waitFor();
  await click('[data-action=researchstatus]');
  const recovery = el('#research-status');
  await recovery.filter({ hasText: 'Director 异常退出' }).waitFor();
  assert.deepEqual(await el('#research-status pre').allTextContents(), [
    `node tools/director.js ${id} --check`,
    `node tools/director.js ${id}`,
  ]);
  run = crypto.randomUUID();
  await session('start');
  await recovery.filter({ hasText: 'Director 在线' }).waitFor();
  assert.equal(await el('#research-status pre').count(), 0);
  assert.deepEqual(await step(), { state: 'waiting' });
  assert.equal(calls, 1);
  await evaluate(first, 'official', 'wrong');
  await session('beat');
  assert.match(await showStatus('等待结算'), /未通过/);
  assert.deepEqual((await admin('board', { id: arena })).rows, []);
  const fixed = (await step()).job;
  assert.equal((await admin('workspace', { project })).tasks[0].analysis.best, null);
  assert.deepEqual((await admin('job', { id: fixed })).parents, [first]);
  await evaluate(fixed, 'official', 'ok');
  assert.deepEqual(await step(), { state: 'done', reason: 'limit' });
  await session('release');
  assert.match(await showStatus('已结束'), /Director 已停止/);
  assert.equal(calls, 2);
  const saved = (await admin('workspace', { project })).tasks[0];
  assert.deepEqual([saved.analysis.best.id, saved.spentTokens, saved.spentMicros], [fixed, 100, 2]);
  assert.deepEqual((await admin('board', { id: arena })).ranks.score, [fixed]);
  const final = (await admin('final', { id: fixed })).id;
  await evaluate(final, 'final', 'ok');
  await evaluate(final, 'general', 'ok');
  const archive = await admin('archive', { id: final });
  const { manifest, source } = await admin('export', { id: archive.id });
  assert.deepEqual([manifest.validation.final.score, manifest.validation.general.score], [1, 1]);
  assert.equal(source.files['main.py'], 'n=int(input())\nprint(n*2)');
  await page.reload();
  await click('nav [data-id=research]');
  await click('[data-action=task]');
  await el('dialog').filter({ hasText: '当前最优：第 2 轮' }).waitFor();
  const totals = await el('dialog').innerText();
  assert.match(totals, /已回报 100 Token · 2 µUSD/);
  assert.match(totals, /配置 fixture（未回报模型） · 2 次 · 100 Token · 2 µUSD/);
  assert.deepEqual(
    saved.usage.map((x) => [x.round, x.tokens, x.micros, x.meter]),
    [
      [1, 50, 1, undefined],
      [2, 50, 1, undefined],
    ],
  );
  assert.match(await el('dialog tbody tr').first().textContent(), /答案错误/);
  assert.match(await el('dialog tbody tr').last().textContent(), /已完成.*修正 #1/);
  assert.deepEqual(JSON.parse(await el('dialog details pre').textContent()), saved);
  assert(!(await el('dialog').textContent()).includes('actual:'));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert(
      await page.evaluate(() =>
        ['dialog', 'html'].every((s) => {
          const root = document.querySelector(s);
          return root.scrollWidth <= root.clientWidth + 1;
        }),
      ),
    );
  }
  // Opt in from the accepted solution. An identical answer must not spend a pair.
  await click('#close');
  await click('[data-action=research]');
  assert.equal(await el('[name=autoRetest]').inputValue(), 'off');
  await el('[name=base]').selectOption(fixed);
  await el('[name=strategy]').selectOption('agent');
  await el('[name=config]').fill(
    JSON.stringify({
      agents: [{ id: agent.id, strategy: 'fixture', model: 'fixture' }],
      limit: 2,
      minutes: 5,
      tokens: 200,
      micros: 2,
      callTokens: 100,
      callMicros: 1,
      seeds: [7, 8],
      weights: { score: 1 },
      patience: 1,
    }),
  );
  await el('[name=autoRetest]').selectOption('on');
  await el('#retest-options').filter({ hasText: '共 8 次执行' }).waitFor();
  await el('[name=autoRetest]').selectOption('off');
  assert.equal(await el('[name=retestNode]').count(), 0);
  await el('[name=autoRetest]').selectOption('on');
  await click('#retest-config');
  await el('[name=retestLimit]').fill('2');
  await click('#save');
  await el('dialog').waitFor({ state: 'hidden' });
  const next = (await admin('workspace', { project })).tasks.find((t) => t.screen);
  assert.deepEqual(
    [next.retest.limit, next.objective, next.seeds, next.screen.leader],
    [2, 'ms', [7], fixed],
  );
  const proposal = await drive(next.id, director, async (prompt) => {
    assert.equal(prompt.references[0].id, fixed);
    assert.ok(!JSON.stringify(prompt).includes('local-docker'));
    return { files: source.files, note: 'duplicate', parents: [fixed], tokens: 10, micros: 1 };
  });
  await evaluate(proposal.job, 'official', 'ok');
  assert.deepEqual(await director('tick', { id: next.id }), { state: 'done', reason: 'plateau' });
  await page.reload();
  await click('nav [data-id=research]');
  await click(`[data-action=task][data-id="${next.id}"]`);
  const text = await el('dialog').innerText();
  assert.match(text, /已用 0\/2 组/);
  assert.match(text, /重复版本，跳过/);
  assert.match(text, /连续多轮未改善/);
  assert.equal(await el('dialog [data-action=final]').count(), 0);
  assert.deepEqual(errors, []);
});
