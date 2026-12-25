import { chromium } from 'playwright-core';

let stage = 'input';
async function open(origin, flag) {
  if (origin !== 'https://forge.aiaimimi.com' || process.stdin.isTTY || (flag && flag !== '--check'))
    throw Error('input');
  process.stdin.setEncoding('utf8');
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk;
    if (value.length > 66) throw Error('size');
  }
  if (!/^[a-f0-9]{64}\r?\n$/.test(value)) throw Error('session');
  const check = flag === '--check';
  stage = 'Chrome';
  const browser = await chromium.launch({ channel: 'chrome', headless: check, chromiumSandbox: true });
  try {
    stage = 'session';
    const context = await browser.newContext({ viewport: null, serviceWorkers: 'block' });
    await context.addCookies([
      {
        name: 'forge',
        value: value.slice(0, 64),
        domain: new URL(origin).hostname,
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
    ]);
    const page = await context.newPage();
    const closed = new Promise((resolve) => page.once('close', resolve));
    stage = 'navigation';
    const response = await page.goto(origin);
    if (response?.status() !== 200 || response.url() !== origin + '/') throw Error('origin');
    stage = 'identity';
    await page
      .locator('#user')
      .filter({ hasText: /^管理员$/ })
      .waitFor({ state: 'attached' });
    stage = 'workspace';
    await page.locator('nav [data-id="nodes"]').filter({ hasText: '节点与授权' }).waitFor();
    console.log('Forge administrator workspace opened.');
    if (!check) return await closed;
    for (const entry of ['problems', 'lab', 'nodes', 'research']) {
      const item = page.locator('nav [data-id="' + entry + '"]');
      await item.click();
      await page.locator('nav [data-id="' + entry + '"].active').waitFor();
    }
    stage = 'logout';
    const linked = await page.evaluate(() => location.hash.startsWith('#project='));
    await page.locator('#auth').click();
    await page
      .locator('#user')
      .filter({ hasText: /^访客$/ })
      .waitFor({ state: 'attached' });
    if (await page.evaluate(() => new URLSearchParams(location.hash.slice(1)).has('project')))
      throw Error('project fragment remained');
    console.log(linked ? 'Forge guest view restored; project link cleared.' : 'Forge guest view restored.');
  } finally {
    await browser.close();
  }
}

try {
  await open(process.argv[2], process.argv[3]);
} catch {
  // Do not print browser errors that might include cookie values or private page content.
  console.error('Forge window failed at ' + stage + '. Check site, session, Chrome and dependencies.');
  process.exitCode = 1;
}
