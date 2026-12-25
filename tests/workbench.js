// Real offline Docker evaluation. Browser, Worker and scheduler share only synthetic records.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { fixture, origin } from './oidc-fixture.js';
import { routeBrowser } from './browser-fixture.js';
import { runner } from '../server/scheduler.js';

const correct = `a=list(map(int,input().split()))
best=n=1
for x,y in zip(a,a[1:]):
    n=n+1 if y>x else 1
    best=max(best,n)
print(best)`;
const wrong = correct.replace('y>x', 'y>=x');
const cases = [
  ['sample', '1 2 3 0 1', '3'],
  ['official', '98761 98761 98762', '2'],
  ['dev', '-2 -1 -1 0', '2'],
  ['official', '1 2 2 3 4', '3'],
  ['final', '10 11', '2'],
  ['general', '4', '1'],
];

async function evaluate(db, node, stage, source, expected) {
  const call = async (op, data) => runner(db, await db.get('identity', node.id), op, data);
  for (const status of expected) {
    const task = await call('claim', { environment: 'browser', profiles: ['standard'] });
    assert.equal(task.stage, stage);
    assert.deepEqual(task.source.files, { 'main.py': source });
    const report = JSON.parse(
      execFileSync(
        'python',
        [
          '-B',
          '-X',
          'utf8',
          '-c',
          'import sys,json; from runner.judge import evaluate; print(json.dumps(evaluate(*json.load(sys.stdin))))',
        ],
        { input: JSON.stringify([task.problem, task.test, task.source]), encoding: 'utf8', timeout: 85000 },
      ),
    );
    assert.equal(report.status, status, report.diagnostic);
    await call('result', { job: task.job, index: task.index, token: task.token, report });
  }
  assert.equal(await call('claim', { environment: 'browser', profiles: ['standard'] }), null);
}

test('author, reviewer and participant: UI to Docker and leaderboard', async (t) => {
  const info = {};
  const { db, env, claims } = await fixture(t, { liveClock: true, info });
  const objects = new Map();
  env.STORE = {
    put: async (k, v) => objects.set(k, v),
    get: async (k) => (objects.has(k) ? { text: async () => objects.get(k) } : null),
  };
  const project = db.create('project', 'root', { name: '工作台验收', public: false, language: 'python' });
  const node = db.create('identity', project.id, {
    role: 'runner',
    name: 'Local Docker',
    location: 'local',
    trusted: true,
    languages: ['python'],
    profiles: ['standard'],
    types: ['standard'],
    memoryMB: 512,
  });
  await db.save(
    project,
    node,
    ...['member', 'author'].map((role) =>
      db.create('identity', project.id, { role, name: role, subject: role }),
    ),
  );
  const browser = await chromium.launch({
    channel: process.env.FORGE_TEST_BROWSER || 'chrome',
    headless: true,
  });
  const errors = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 940 },
      serviceWorkers: 'block',
    });
    await routeBrowser(t, context, env, claims);
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror', (e) => errors.push(e.message));
    const el = (s) => page.locator(s);
    const click = (s) => el(s).click();
    const see = (s, text) => el(s).filter({ hasText: text }).first().waitFor();
    const login = async (sub) => {
      info.sub = claims.sub = sub;
      await page.goto(origin + '/auth/login');
      await click('a');
      await click('a');
      await see('#user', sub === 'subject-A' ? '管理员' : sub);
    };
    const capture = async (name) => {
      assert(
        await page.evaluate(() =>
          [document.documentElement, ...document.querySelectorAll('dialog,.coding,.reading,.author')].every(
            (x) => x.scrollWidth <= x.clientWidth + 1,
          ),
        ),
      );
      if (process.argv[2]) await page.screenshot({ path: process.argv[2] + '-' + name + '.png' });
    };
    await login('author');
    await click('[data-action=draft]');
    await el('[name=code]').fill('RiseRun');
    await el('[name=title]').fill('最长连续上升段');
    await el('[name=statement]').fill('<img src=x>');
    assert.equal(await el('.statement img').count(), 0);
    await el('[name=statement]').fill(
      '## 题目描述\n给定一个整数序列，求最长**严格递增**连续段的长度。\n\n## 输入\n一行整数，空格分隔。\n## 输出\n输出最长连续段的长度。',
    );
    await see('.statement strong', '严格递增');
    await click('[value=cpp]');
    await el('.case-row select').last().selectOption('dev');
    await click('#save');
    await see('#issue', '至少一个正式测试点');
    for (const [i, [tier, input, expected]] of cases.entries()) {
      if (i >= 2) await click('#add-case');
      const row = el('.case-row').nth(i);
      await row.locator('select').selectOption(tier);
      await row.locator('textarea').first().fill(input);
      await row.locator('textarea').last().fill(expected);
    }
    await click('#mode');
    assert.equal(JSON.parse(await el('[name=content]').inputValue()).cases.length, cases.length);
    await click('#mode');
    await capture('author');
    await page.setViewportSize({ width: 390, height: 900 });
    await capture('author-mobile');
    await page.setViewportSize({ width: 1440, height: 940 });
    await click('#save');
    await see('main', '未发布');
    assert.equal(await el('[data-action=publish]').count(), 0);
    await login('subject-A');
    await click('nav [data-id=problems]');
    await click('[data-action=publish]');
    await see('.review', '6 个测试点');
    await click('#save');
    await click('[data-action=arena]');
    await el('[name=title]').fill('RiseRun 挑战');
    await click('#save');
    await see('main', '暂无通过正式评测');
    await login('member');
    assert.equal(await el('[data-action=draft]').count(), 0);
    await click('[data-action=problem]:has-text("查看题面")');
    await click('#run');
    await see('#issue', '请先填写代码');
    await el('#code').fill('if True:');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    assert.equal(await el('#code').inputValue(), 'if True:\n    ');
    await el('#language').selectOption('cpp');
    await see('#filename', 'main.cpp');
    await el('#code').fill('int main() {}');
    await click('#source-mode');
    assert.equal(JSON.parse(await el('#code').inputValue()).files['main.cpp'], 'int main() {}');
    await el('#language').selectOption('python');
    assert.equal(await el('#code').inputValue(), 'if True:\n    ');
    await el('#code').fill(wrong);
    assert.equal(await el('.case').count(), 2);
    assert(!(await el('dialog').textContent()).includes('98761'));
    await page.keyboard.press('Escape');
    await click('[data-action=submit]');
    assert.equal(await el('#code').inputValue(), wrong);
    const run = async (stage, source, expected) => {
      await click(stage === 'dev' ? '#run' : '#send');
      await see('#result', '排队中');
      assert(await el('#send').isDisabled());
      await evaluate(db, node, stage, source, expected);
      await see('#result', expected.at(-1) === 'ok' ? '已完成' : '答案错误');
      await el('#send:enabled').waitFor();
    };
    await run('dev', wrong, ['ok', 'wrong']);
    await see('#result', '-2 -1 -1 0');
    await see('#result .split pre', '4');
    assert.equal(await el('#result .split pre').first().textContent(), '2');
    await capture('wrong');
    await page.setViewportSize({ width: 390, height: 900 });
    await el('#result .split').scrollIntoViewIfNeeded();
    await capture('wrong-mobile');
    await page.setViewportSize({ width: 1440, height: 940 });
    await run('official', wrong, ['wrong']);
    assert(!/98761|actual:|"details"/.test(await el('#result').textContent()));
    await see('#result', '已处理 1/2');
    await page.keyboard.press('Escape');
    await el('[data-action=job]').first().click();
    await see('#history', '答案错误');
    await click('#save');
    assert.equal(await el('#code').inputValue(), wrong);
    await el('#code').fill(correct);
    await run('dev', correct, ['ok', 'ok']);
    await run('official', correct, ['ok', 'ok']);
    await capture('accepted');
    await click('#ranking');
    await see('main', '排行榜');
    await see('tbody', 'member');
    assert.equal(await el('tbody tr').count(), 1);
    await click('[data-action=source]');
    await see('#file-code', 'best=max');
    assert.equal(await el('#file-code').textContent(), correct);
    await page.keyboard.press('Escape');
    await click('[data-action=submit]');
    await click('#restore');
    await see('.match', '修改提交');
    assert.equal(await el('#code').inputValue(), correct);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
