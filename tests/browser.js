import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const browser = await chromium.launch({
  channel: process.env.FORGE_TEST_BROWSER || 'chrome',
  headless: true,
});
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 940 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:8791');
  const guest = page.locator('#user').filter({ hasText: '访客' });
  await guest.waitFor();
  await page.locator('#auth').click();
  const key = readFileSync('.dev.vars', 'utf8').match(/^FORGE_ADMIN_KEY=(.+)$/m)[1];
  await page.locator('input[name=token]').fill(key);
  await page.locator('#save').click();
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
    await page.locator('dialog textarea').waitFor();
    await page.keyboard.press('Escape');
    assert(!(await page.locator('dialog').isVisible()));
    await page.locator('#theme').click();
  }
  const other = await context.newPage();
  await other.goto('http://127.0.0.1:8791/#project=' + demo);
  await other.locator('nav [data-id="nodes"]').click();
  await other.locator('[data-action="audit"]').waitFor();
  await page.locator('#auth').click();
  await guest.waitFor({ state: 'attached' });
  assert.equal(await page.evaluate(() => location.hash), '');
  assert.equal(await page.locator('#auth').textContent(), '登录');
  assert.equal(await page.locator('nav [data-id="nodes"]').count(), 0);
  assert.equal(await page.locator('#project option[value="' + demo + '"]').count(), 0);
  await other.locator('#reload').click();
  await other.locator('#user').filter({ hasText: '访客' }).waitFor();
  assert.equal(await other.evaluate(() => location.hash), '');
  assert.equal(await other.locator('h1').textContent(), '项目概览');
  assert.equal(await other.locator('[data-action="audit"]').count(), 0);
  assert.equal(await other.locator('#project option[value="' + demo + '"]').count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    'browser: login, seasons, lineage, audit, 7 sections × 2 widths, dialog, theme, two-tab logout passed',
  );
} finally {
  await browser.close();
}
