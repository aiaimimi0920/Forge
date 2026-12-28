import { $, api, btn, esc, modal, short, table } from './ui.js';

const nodes = { none: '未启用', idle: '原环境在线', busy: '在线，当前忙碌', unavailable: '不可用' };

function report(task, people, r) {
  const names = new Map(people.map((p) => [p.id, p.name]));
  const rows = r.slots.map(({ model, active, remaining }, i) => {
    const { id, strategy } = task.agents[i];
    return [
      esc(names.get(id) ?? short(id)) + (r.next === i ? ' · 下一位' : ''),
      esc(model),
      esc(strategy),
      active ? `剩余 ${remaining} 次` : '身份不可用',
    ];
  });
  const status = r.issues.length
    ? '<div role="alert">' + r.issues.map(esc).join('；') + '</div>'
    : '<strong>当前轮次满足服务端条件</strong> · 本机模型接入尚未验证';
  const rounds = Math.min(
    r.submissions,
    Math.floor(r.tokens / r.callTokens),
    Math.floor(r.micros / r.callMicros),
  );
  return (
    status +
    `<p>截止 ${esc(new Date(r.deadline).toLocaleString())} · 固定复测：${esc(nodes[r.node])}</p>` +
    table(
      ['额度', '可用', '单轮预留'],
      [
        ['Token', r.tokens, r.callTokens],
        ['费用（µUSD）', r.micros, r.callMicros],
      ],
    ) +
    `<p>还可提交 ${r.submissions} 次。按单轮上限计算，现有预算和提交额度可覆盖 ${rounds} 轮，另受场次配额与停止条件限制。</p>` +
    table(['参与者', '请求模型', '策略', '场次配额'], rows) +
    '<h3>在 director 所在机器检查模型</h3>' +
    '<p>确认已授权后，在配置好 Forge 与研发服务独立密钥的终端执行。不要把密钥粘贴到网页。</p>' +
    `<pre>node tools/director.js ${esc(task.id)} --check</pre>` +
    '<p>Responses 模式只读取模型目录，并核对本机 FORGE_RATES 和最低预算。默认研发服务仅检查本机配置。不会生成、提交答案或预扣额度。</p>'
  );
}

export async function openPreflight(id, w) {
  modal('研发启动检查', '<div id="preflight" aria-live="polite">正在检查任务和配额…</div>');
  const root = $('#preflight');
  try {
    const data = await api('researchcheck', { id });
    if (!root.isConnected || !$('dialog').open) return;
    root.innerHTML = report(
      w.tasks.find((t) => t.id === id),
      w.people,
      data,
    );
  } catch (e) {
    root.textContent = e.message;
  }
  if (root.isConnected && $('dialog').open)
    root.insertAdjacentHTML('beforeend', btn('researchcheck', '重新检查', id));
}
