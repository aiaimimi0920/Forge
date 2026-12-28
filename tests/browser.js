import { chromium } from 'playwright-core';
import test from 'node:test';
import { prepareBrowser } from './browser-fixture.js';
import { origin } from './oidc-fixture.js';
import assert from 'node:assert/strict';
test('NAccount-only browser workspace', async (t) => {
  const browser = await chromium.launch({
    channel: process.env.FORGE_TEST_BROWSER || 'chrome',
    headless: true,
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 940 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    const enable = await prepareBrowser(t, context);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.goto(origin);
    const guest = page.locator('#user').filter({ hasText: '访客' });
    await guest.waitFor();
    assert(await page.locator('#auth').isDisabled());
    assert.equal(await page.locator('[data-action="login"],input[type="password"]').count(), 0);
    enable();
    await page.reload();
    await page.locator('[data-action="login"]').waitFor();
    await page.setViewportSize({ width: 390, height: 900 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.locator('[data-action="login"]').click();
    await page.locator('a').click();
    await page.locator('a').click();
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.getByText('最近评测', { exact: true }).waitFor();
    const demo = await page
      .locator('#project option')
      .filter({ hasText: '实验场 · ' })
      .last()
      .getAttribute('value');
    await page.selectOption('#project', demo);
    await page.getByText('F008', { exact: true }).waitFor();
    await page.reload();
    await page.getByText('F008', { exact: true }).waitFor();
    assert.equal(await page.locator('#project').inputValue(), demo);
    assert.equal(await page.evaluate(() => location.hash), '#project=' + demo);
    if (process.argv[2]) await page.screenshot({ path: process.argv[2] });
    await page.locator('nav [data-id="problems"]').click();
    await page.locator('[data-action="arena"]').first().click();
    assert.equal(await page.locator('[name="rounds"]').inputValue(), '1');
    await page.keyboard.press('Escape');
    await page.locator('nav [data-id="lab"]').click();
    await page.locator('[data-action="lineage"]').first().click();
    await page.locator('dialog pre').waitFor();
    assert((await page.locator('dialog pre').textContent()).includes('得分'));
    await page.keyboard.press('Escape');
    await page.locator('nav [data-id="nodes"]').click();
    await page.getByText('当前租约 / 上次轮询', { exact: true }).waitFor();
    await page.getByText('尚未轮询', { exact: true }).first().waitFor();
    await page.getByText('通信恢复中 · 短用例优先', { exact: true }).waitFor();
    await page.getByText('I/O 压力较高', { exact: true }).waitFor();
    await page.getByText('容器启动偏慢 · 平均 4.30 秒（3 次）', { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 900 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.locator('[data-action="dispatch"]').click();
    await page.locator('select[name=mode]').selectOption('pause');
    await page.locator('dialog label').filter({ hasText: 'Other' }).locator('select').selectOption('allow');
    await page.locator('#save').click();
    const runner = page.locator('tr').filter({ hasText: 'Fixture runner' }).filter({ hasText: '调度设置' });
    await runner.getByText('已暂停', { exact: true }).waitFor();
    assert.equal(await runner.getByText(/通信恢复中/).count(), 0);
    assert.equal(await runner.getByText(/压力较高/).count(), 0);
    assert.equal(await runner.getByText(/容器启动/).count(), 0);
    await runner.getByText('Other', { exact: true }).waitFor();
    await page.locator('[data-action="grant"]').click();
    assert.equal(await page.locator('select[name=role]').inputValue(), 'viewer');
    await page.locator('input[name=name]').fill('Browser viewer');
    await page.locator('input[name=subject]').fill('browser-viewer');
    await page.locator('#save').click();
    await page.getByText('viewer · NAccount', { exact: true }).waitFor();
    assert(!(await page.locator('dialog').isVisible()));
    await page.locator('[data-action="calibration"]').first().click();
    await page.locator('dialog pre').waitFor();
    assert((await page.locator('dialog pre').textContent()).includes('sum_squares_v2'));
    await page.keyboard.press('Escape');
    await page.locator('[data-action="audit"]').click();
    await page.locator('dialog pre').waitFor();
    assert((await page.locator('dialog pre').textContent()).includes('result'));
    await page.keyboard.press('Escape');
    await page.locator('nav [data-id="research"]').click();
    await page.locator('[data-action="research"]').click();
    await page.locator('dialog select[name=base]').waitFor();
    assert((await page.locator('dialog select[name=base]').textContent()).includes('从题面开始'));
    await page.keyboard.press('Escape');
    for (const size of [1440, 390]) {
      await page.setViewportSize({ width: size, height: 900 });
      for (const name of [
        '题库与版本',
        '竞赛与排名',
        '评测与实验',
        '研发任务',
        '算法仓库',
        '节点与授权',
        '项目概览',
      ]) {
        await page.locator('nav button').filter({ hasText: name }).click();
        await page.getByRole('heading', { name, exact: true }).waitFor();
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      await page.getByText('＋ 新建题目', { exact: true }).click();
      await page.locator('dialog textarea[name=statement]').waitFor();
      await page.keyboard.press('Escape');
      assert(!(await page.locator('dialog').isVisible()));
      await page.locator('#theme').click();
    }
    const other = await context.newPage();
    await other.goto(origin + '/#project=' + demo);
    await other.locator('nav [data-id="nodes"]').click();
    await other.locator('[data-action="audit"]').click();
    await other.locator('dialog pre').waitFor();
    await page.locator('#auth').click();
    await guest.waitFor({ state: 'attached' });
    assert.equal(await page.evaluate(() => location.hash), '');
    assert.equal(await page.locator('#auth').textContent(), 'NAccount 登录');
    assert.equal(await page.locator('nav [data-id="nodes"]').count(), 0);
    assert.equal(await page.locator('#project option[value="' + demo + '"]').count(), 0);
    await other.locator('#user').filter({ hasText: '访客' }).waitFor();
    assert.equal(await other.locator('dialog pre').count(), 0);
    assert.equal(await other.evaluate(() => location.hash), '');
    assert.equal(await other.locator('h1').textContent(), '项目概览');
    assert.equal(await other.locator('[data-action="audit"]').count(), 0);
    assert.equal(await other.locator('#project option[value="' + demo + '"]').count(), 0);
    await page.locator('#auth').click();
    await page.getByText('Continue').waitFor();
    assert.equal(new URL(page.url()).pathname, '/auth/login');
    assert.deepEqual(errors, []);
    console.log(
      'browser: login, seasons, lineage, audit, 7 sections × 2 widths, dialog, theme, two-tab logout passed',
    );
  } finally {
    await browser.close();
  }
});
