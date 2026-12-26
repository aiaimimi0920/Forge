// Real offline Docker evaluation. Browser, Worker and scheduler share only synthetic records.
import assert from 'node:assert/strict';
import test from 'node:test';
import { judge } from './docker-judge.js';
import { chromium } from 'playwright-core';
import { fixture, origin } from './oidc-fixture.js';
import { routeBrowser } from './browser-fixture.js';
import { runner } from '../server/scheduler.js';
import { arenaApi } from '../server/arena.js';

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

const hello = { environment: 'browser', profiles: ['standard'] };
const call = async (db, node, op, data) => runner(db, await db.get('identity', node.id), op, data);
async function finish(db, node, task, stage, source, status) {
  assert.equal(task.stage, stage);
  assert.deepEqual(task.source.files, { 'main.py': source });
  const report = await judge(task);
  assert.equal(report.status, status, report.diagnostic);
  await call(db, node, 'result', { job: task.job, index: task.index, token: task.token, report });
}

async function evaluate(db, node, stage, source, expected, finished = true) {
  for (const status of expected)
    await finish(db, node, await call(db, node, 'claim', hello), stage, source, status);
  if (finished) assert.equal(await call(db, node, 'claim', hello), null);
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
  const nodes = [1, 2, 3].map((i) =>
    db.create('identity', project.id, {
      role: 'runner',
      name: `Local Docker ${i}`,
      location: 'local',
      trusted: true,
      languages: ['python'],
      profiles: ['standard'],
      types: ['standard'],
      memoryMB: 512,
    }),
  );
  const [node] = nodes;
  await db.save(
    project,
    ...nodes,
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
      // Deliberately mis-key the first official answer, then repair it from the report.
      await row
        .locator('textarea')
        .last()
        .fill(i === 1 ? '99' : expected);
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
    await click('[data-action=verifydraft]');
    await el('[name=mode]').selectOption('json');
    await el('[name=reference]').fill(JSON.stringify({ language: 'python', files: { 'main.py': correct } }));
    await click('#save');
    await see('#verification', '排队中');
    await page.keyboard.press('Escape');
    await click('[data-action=verifydraft]:has-text("验题报告")');
    await see('#verification', '排队中');
    await see('#verification', '匹配的本地节点离线');
    await click('#verify-action');
    await see('#verification', '已取消');
    await click('#verify-action');
    await el('[name=reference]').fill(correct);
    await click('#save');
    await see('#verification', '排队中');
    const earlier = await call(db, node, 'claim', hello);
    const later = await call(db, nodes[1], 'claim', hello);
    await finish(db, nodes[1], later, 'verify', correct, 'wrong');
    await see('#verification', '正在核对更早的测试点');
    // Exercise both polling transitions without waiting 90 s in the browser.
    const shiftDeadline = async (offset) => {
      const v = await db.get('verification', earlier.job);
      v.leases[earlier.index].until = Date.now() + offset;
      await db.save(v);
    };
    await shiftDeadline(30000);
    await see('#verification', '有测试点待续约');
    await shiftDeadline(-1);
    await see('#verification', '1 个测试点未按时回报');
    const retry = await call(db, nodes[2], 'claim', hello);
    assert.equal(retry.index, earlier.index);
    await finish(db, nodes[2], retry, 'verify', correct, 'ok');
    await see('#verification', '题包第 2 点');
    await see('#verification', '重试 1 次');
    assert.doesNotMatch(await el('#verification').textContent(), /待续约|未按时回报/);
    assert(!/98761|actual:|best=n/.test(await el('#verification').textContent()));
    await click('[data-action=fixcase]');
    await see('.case-row .bad', '正式 · 原题包第 2 点');
    const focus = el('.case-row textarea:focus');
    assert.equal(await focus.inputValue(), '99');
    await focus.fill(cases[1][2]);
    await click('#save');
    await click('[data-action=verifydraft]:has-text("参考解验题")');
    await el('[name=reference]').fill(correct);
    await el('[name=wrong]').fill(wrong);
    await click('#save');
    await see('#verification', '排队中');
    const tasks = await Promise.all(nodes.map((n) => call(db, n, 'claim', hello)));
    assert.deepEqual(tasks.map((task) => task.index).sort(), [0, 1, 2]);
    await see('#verification', '3 个节点执行中');
    await page.setViewportSize({ width: 390, height: 900 });
    await capture('verify-mobile');
    await page.setViewportSize({ width: 1440, height: 940 });
    await Promise.all(tasks.map((task, i) => finish(db, nodes[i], task, 'verify', correct, 'ok')));
    await Promise.all(nodes.slice(0, 2).map((n) => evaluate(db, n, 'verify', correct, ['ok'], false)));
    await see('#verification', '参考解通过 5/6');
    await evaluate(db, node, 'verify', correct, ['ok'], false);
    await evaluate(db, node, 'verify', wrong, ['wrong']);
    await see('#verification', '正式集第 1 点已将错误解判为 wrong');
    await see('#verification', '参考解正式集得分 1');
    assert(!/98761|actual:|best=n/.test(await el('#verification').textContent()));
    await page.keyboard.press('Escape');
    await login('subject-A');
    await click('nav [data-id=problems]');
    await click('[data-action=publish]');
    await see('.review', '6 个测试点');
    await see('.review .report', '样例 1 · 开发 1 · 正式 2 · 终测 1 · 泛化 1');
    await see('.review .report', '参考解通过 6/6');
    assert(!(await el('.review').textContent()).includes('未执行参考解'));
    await click('#save');
    await click('[data-action=arena]');
    await el('[name=title]').fill('RiseRun 挑战');
    await click('#save');
    await see('main', '暂无通过正式评测');
    await login('member');
    assert.equal(await el('[data-action=draft]').count(), 0);
    assert.equal(await el('[data-action=verifydraft]').count(), 0);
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
    await page.keyboard.press('Escape');

    // The first shard is not the full dataset. Only the last review can warn
    // about missing tiers, without retaining the earlier private inputs in the DOM.
    const admin = { id: 'admin', role: 'admin' };
    const shards = [];
    for (const [tier, input, expected] of cases.slice(0, 2)) {
      const row = await arenaApi(db, admin, 'shard', {
        project: project.id,
        cases: [{ tier, input, expected }],
      });
      shards.push(row.id);
    }
    const split = await arenaApi(db, admin, 'draft', {
      project: project.id,
      problem: { code: 'Split', title: '分片审核', type: 'standard', statement: '分片题', shards },
    });
    await login('subject-A');
    await click('nav [data-id=problems]');
    await click(`[data-action=publish][data-id="${split.id}"]`);
    await see('#title', '审核分片 1 / 2');
    assert.equal(await el('.coverage').count(), 0);
    await click('#save');
    await see('#title', '审核分片 2 / 2');
    await see('.coverage', '样例 1 · 开发 0 · 正式 1 · 终测 0 · 泛化 0');
    await see('.coverage [role=alert]', '缺少开发、终测、泛化集，无法独立终测和归档');
    assert(!(await el('#fields').textContent()).includes(cases[0][1]));
    await page.setViewportSize({ width: 390, height: 900 });
    await capture('review-mobile');
    assert(await el('#save').isEnabled());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
