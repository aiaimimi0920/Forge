export const tiers = { sample: '样例', dev: '开发', official: '正式', final: '终测', general: '泛化' };

export function coverage(cases) {
  const counts = Object.fromEntries(Object.keys(tiers).map((tier) => [tier, 0]));
  for (const { tier } of cases) counts[tier]++;
  const missing = Object.keys(counts).filter((k) => !counts[k]);
  return { counts, missing };
}

export function coverageText(counts) {
  return Object.entries(counts)
    .map(([tier, n]) => `${tiers[tier]} ${n}`)
    .join(' · ');
}

export function coverageReview(cases, verified = false, problem = {}) {
  if (verified) return '';
  const { counts, missing } = coverage(cases);
  const notes = [];
  if (!counts.sample && !counts.dev) notes.push('无法运行开发测试');
  if (!counts.final || !counts.general) notes.push('无法独立终测和归档');
  const advice =
    problem.node || problem.repeat > 1
      ? '固定节点或重复计时的题目不支持草稿验题。请核对测试数据与计时设置后再发布。'
      : '可返回草稿选择“参考解验题”，或在本机运行 <code>node tools/forge.js verify problem.json reference.json</code>。';
  return `<div class="coverage"><p>${coverageText(counts)}</p>
    ${missing.length ? `<p role="alert">缺少${missing.map((k) => tiers[k]).join('、')}集${notes.length ? '，' + notes.join('，') : ''}。</p>` : ''}
    <p class="dim">这里只统计测试点，未执行参考解。${advice}</p></div>`;
}
