import assert from 'node:assert/strict';

// Delay delivery, not the requests: the Worker must still authorize each read.
export async function holdSources(page, count, includeTiming = false) {
  await page.evaluate(
    ({ count, includeTiming }) => {
      window.releaseSource = null;
      const fetch = window.fetch,
        pending = [];
      let remaining = count;
      window.fetch = async (...args) => {
        if (args[0] !== '/api/source' && !(includeTiming && args[0] === '/api/timing')) return fetch(...args);
        if (!--remaining) window.fetch = fetch;
        const response = await fetch(...args);
        const body = await response.json();
        return {
          ok: response.ok,
          json: () =>
            new Promise((resolve) => {
              pending.push(() => resolve(body));
              if (pending.length === count)
                window.releaseSource = () => pending.forEach((release) => release());
            }),
        };
      };
    },
    { count, includeTiming },
  );
}

export async function checkVersions({ page, el, click, see, capture, baseline, revised, correct }) {
  await click('#result .trend summary');
  const rows = el('#result .trend tbody tr');
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.first().locator('td').first().textContent(), baseline);
  assert.equal(await rows.last().locator('td').first().textContent(), '本次');
  await el('#result [data-restore]').first().click();
  await see('#revision-diff', '− 7 │ # second accepted version');
  assert.equal(await el('#code').inputValue(), revised);
  await click('#keep-draft');
  assert.equal(await el('#code').inputValue(), revised);
  await see('#quota', '已用 5/');
  await click('#ranking');
  await click('nav [data-id=lab]');
  await el('[data-action=job]').first().click();
  await see('#history .metrics', baseline);
  assert.doesNotMatch(await el('#history').textContent(), /98761|actual:|"details"/);
  await el('#history [data-restore]').first().click();
  await see('#revision-diff', '− 7 │ # second accepted version');
  assert.equal(await el('#code').inputValue(), revised);
  await click('#apply-revision');
  assert.equal(await el('#code').inputValue(), correct);
  await see('#quota', '已用 5/');
  await page.keyboard.press('Escape');

  await click('[data-action=compare]');
  await click('#compare-run');
  await see('#file-diff', '+ 7 │ # second accepted version');
  await see('#pair-scores .metrics', '持平');
  await see('#pair-scores', '基准版本有多个执行节点');
  await see('#pair-timing', '每个测试点仅运行 1 次，无法估计抖动');
  assert.equal(await el('#ab-open').count(), 0);
  assert.doesNotMatch(await el('#pair-timing').textContent(), /Local Docker|browser|98761/);
  const clocks = el('#pair-scores tbody tr').filter({ hasText: / ms/ });
  assert.equal(await clocks.count(), 4);
  assert.equal(await clocks.locator('.good, .bad').count(), 0);
  await see('#pair-scores th', '基准');
  await capture('versions');
  await page.setViewportSize({ width: 390, height: 900 });
  await capture('versions-mobile');
  await click('#swap');
  assert.equal(await el('#file-diff').count(), 0);
  await holdSources(page, 3, true);
  await click('#compare-run');
  await page.waitForFunction(() => !!window.releaseSource);
  await click('#swap');
  await click('#compare-run');
  await see('#file-diff', '+ 7 │ # second accepted version');
  await see('#pair-timing', '基准版本有多个执行节点');
  await page.evaluate(() => window.releaseSource());
  assert.equal(await el('#file-diff').textContent(), '+ 7 │ # second accepted version');
  assert.match(await el('#pair-timing').textContent(), /基准版本有多个执行节点/);
  await click('#swap');
  // Force one rejected timing request without blocking either authorized source read.
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = (url, options) => {
      if (url !== '/api/timing') return fetch(url, options);
      window.fetch = fetch;
      return fetch(url, { ...options, body: '{}' });
    };
  });
  await click('#compare-run');
  await see('#pair-timing', '无法核对计时条件');
  await see('#file-diff', '− 7 │ # second accepted version');
  assert(await el('#compare-run').isEnabled());
  await click('#compare-run');
  await see('#pair-scores', '候选版本有多个执行节点');
  await el('#compare-base').selectOption({ index: 2 });
  await click('#compare-run');
  await see('#pair-scores', '仅比较源码');
  assert.equal(await el('#pair-timing').count(), 0);
  await el('#compare-base').selectOption(await el('#compare-candidate').inputValue());
  assert(await el('#compare-run').isDisabled());
  await see('#issue', '请选择两个不同的提交');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 940 });
}

export async function checkExperiment({ page, el, click, see, capture, node, hello, run }) {
  const open = async () => {
    await click('[data-action=compare]');
    await click('#compare-run');
    await click('#ab-open');
  };
  assert.equal(await run('claim', hello), null);
  await open();
  await see('#pair-experiment', '共 16 次');
  await el('#ab-node').selectOption(node.id);
  await click('#ab-start');
  await see('#ab-progress', '排队中 0/16');
  const first = await run('claim', hello);
  await see('#ab-progress', '1 个节点执行中');
  await page.keyboard.press('Escape');
  await open();
  await see('#ab-progress', first.job.slice(0, 8));
  await click('#ab-cancel');
  await see('#pair-experiment', '已取消');
  await click('#ab-refresh');
  await el('#ab-node').selectOption(node.id);
  await click('#ab-start');
  await see('#ab-progress', '排队中');
  // Synthetic timings for deterministic report rendering. Real timings: experiment-host.js.
  for (let i = 0; i < 16; i++) {
    const { job, token, index, source, stage } = await run('claim', hello);
    assert.equal(stage, 'experiment');
    const ms = source.files['main.py'].includes('# second') ? 6 : 10;
    await run('result', {
      job,
      token,
      index,
      report: { status: 'ok', score: 1, ms, memory: 10, cpu: 1, p95: ms, p99: ms },
    });
  }
  await see('#pair-experiment', '建议另做独立终测');
  await see('#pair-experiment', '减少 40%');
  await click('#ab-refresh');
  await see('#pair-experiment', '已取消');
  await see('#pair-experiment', '候选更快 4/4 轮');
  await page.setViewportSize({ width: 390, height: 900 });
  await click('#pair-experiment details details summary');
  await capture('paired-mobile');
  await click('#swap');
  assert.equal(await el('#pair-experiment').textContent(), '');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 940 });
}

export async function checkTimingDraft({ page, el, click, see, capture }) {
  await click('[data-action=timingdraft]');
  await see('#title', '另建计时副本');
  await see('#fields', '不继承验题报告');
  assert.equal(await el('[name=node] option').count(), 1);
  await see('[name=node]', 'Local Docker 1');
  await el('[name=repeat]').fill('5');
  await page.setViewportSize({ width: 390, height: 900 });
  await capture('timing-copy-mobile');
  await click('#save');
  const copy = el('main tbody tr').filter({ hasText: '计时 · 最长连续上升段' });
  await copy.waitFor();
  assert.match(await copy.textContent(), /未发布/);
  assert.equal(await copy.locator('[data-action=timingdraft]').count(), 0);
  await copy.locator('[data-action=publish]').click();
  await see('.review', '固定节点 · 每点计时 5 次');
  await see('.review', '不支持草稿验题');
  assert.equal(await el('.review .report').count(), 0);
  await page.keyboard.press('Escape');
  await click('[data-action=verifydraft]:has-text("验题报告")');
  await see('#verification', '参考解通过 6/6');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 940 });
}
