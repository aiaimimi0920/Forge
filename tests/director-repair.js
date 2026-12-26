// Offline integration: actual Worker, director and Docker judge, deterministic proposals.
import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../server/index.js';
import { drive } from '../tools/director.js';
import { chromium } from 'playwright-core';
import { fixture, origin } from './oidc-fixture.js';
import { routeBrowser } from './browser-fixture.js';
import { judge } from './docker-judge.js';

test('private draft → wrong → repair from own source → board → final and generalization', async (t) => {
  const { env, claims } = await fixture(t, { liveClock: true }),
    objects = new Map();
  const browser = await chromium.launch({
    channel: process.env.FORGE_TEST_BROWSER || 'chrome',
    headless: true,
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await routeBrowser(t, context, env, claims);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);
  const el = (selector) => page.locator(selector);
  const click = (selector) => el(selector).click();
  env.STORE = {
    put: (key, value) => objects.set(key, value),
    get: (key) => (objects.has(key) ? { text: () => objects.get(key) } : null),
  };
  const client = (token) => async (op, data) => {
    const res = await worker.fetch(
      new Request(origin + '/api/' + op, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(data),
      }),
      env,
    );
    assert.equal(res.status, 200, op);
    return res.json();
  };
  const admin = client(env.FORGE_ADMIN_KEY);
  const project = (await admin('project', { name: '本机修正验收', language: 'python' })).id;
  const grant = (role) => admin('access', { project, role, name: role, trusted: role === 'runner' });
  const author = client((await grant('author')).token),
    director = client((await grant('director')).token),
    node = client((await grant('runner')).token),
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
  await click('[data-action=task]');
  await el('dialog').filter({ hasText: '尚无提交' }).waitFor();
  // Keep the modal open to suspend browser polling during Docker calls.
  const [{ id, repairFailures }] = (await admin('workspace', { project })).tasks;
  assert.equal(repairFailures, true);
  async function evaluate(job, tier, status) {
    const task = await node('claim', { environment: 'local-docker', profiles: ['standard'] });
    assert.equal(task.job, job);
    assert.equal(task.test.tier, tier);
    const report = await judge(task);
    assert.equal(report.status, status, report.diagnostic);
    await node('result', { job, index: task.index, token: task.token, report });
  }
  const wrong = 'n=int(input())\nprint(abs(n)*2)';
  let calls = 0;
  const step = () =>
    drive(id, director, async (prompt) => {
      calls++;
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
    });
  const first = (await step()).job;
  assert.deepEqual(await step(), { state: 'waiting' });
  await evaluate(first, 'official', 'wrong');
  assert.deepEqual((await admin('board', { id: arena })).rows, []);
  const fixed = (await step()).job;
  assert.equal((await admin('workspace', { project })).tasks[0].analysis.best, null);
  assert.deepEqual((await admin('job', { id: fixed })).parents, [first]);
  await evaluate(fixed, 'official', 'ok');
  assert.deepEqual(await step(), { state: 'done', reason: 'limit' });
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
  assert.deepEqual(errors, []);
});
