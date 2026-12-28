import { esc, short } from './ui.js';

const amount = (tokens, micros) => `${tokens} Token · ${micros} µUSD`;

export function usageReport(task, byId, people) {
  const hold = task.reservation;
  const availableTokens = task.tokens - task.spentTokens;
  const availableMicros = task.micros - task.spentMicros;
  const reported = amount(task.spentTokens - (hold?.tokens ?? 0), task.spentMicros - (hold?.micros ?? 0));
  const profiles = new Map(task.agents.map((p) => [p.id, p]));
  const names = new Map(people.map((p) => [p.id, p.name]));
  const groups = new Map();
  const rounds = new Map();
  let aliases = false;
  for (const item of task.usage ?? []) {
    const { round, agent, meter, tokens, micros } = item;
    const requested = profiles.get(agent)?.model;
    const model = meter
      ? `${requested === 'auto' ? 'auto → ' : ''}${meter.model}`
      : `配置 ${requested}（未回报模型）`;
    const alias = meter?.reportedModel && meter.reportedModel !== meter.model;
    if (alias) aliases = true;
    const key = JSON.stringify([agent, meter?.model, alias ? meter.reportedModel : null]);
    const name = byId.get(task.jobs[round - 1])?.name ?? names.get(agent) ?? short(agent);
    const group = groups.get(key) ?? {
      name,
      model,
      returned: alias ? meter.reportedModel : null,
      count: 0,
      tokens: 0,
      micros: 0,
    };
    group.count++;
    group.tokens += tokens;
    group.micros += micros;
    groups.set(key, group);
    rounds.set(round, [
      esc(model) + (alias ? `<br>返回 ${esc(meter.reportedModel)}` : ''),
      meter ? `${meter.inputTokens} / ${meter.outputTokens}` : '—',
      tokens,
      micros,
    ]);
  }
  let html = `<h3>生成用量</h3><p>已回报 ${reported} · 可用 ${amount(availableTokens, availableMicros)}</p>`;
  if (hold) {
    const name = hold.agent ? (names.get(hold.agent) ?? short(hold.agent)) : '身份未记录';
    const unknown = task.reason === 'unknown' || hold.until <= Date.now();
    html += `<p role="status">第 ${task.jobs.length + 1} 轮 · ${esc(name)} · 预留 ${amount(hold.tokens, hold.micros)} · ${unknown ? '用量待核对，请勿重放' : '等待提案回执'}</p>`;
  }
  if (groups.size)
    html +=
      '<ul>' +
      Array.from(
        groups.values(),
        (g) =>
          `<li>${esc(g.name)} · ${esc(g.model)}${g.returned ? `（返回 ${esc(g.returned)}）` : ''} · ${g.count} 次 · ${amount(g.tokens, g.micros)}</li>`,
      ).join('') +
      '</ul>';
  if (rounds.size < task.jobs.length) html += '<p>部分历史提交没有分项记录，仅计入总量。</p>';
  if (aliases) html += '<p role="alert">返回模型名与请求不同，请核对模型映射和费率。</p>';
  if (
    task.state === 'active' &&
    (availableTokens < task.callTokens || availableMicros < task.callMicros) &&
    !hold &&
    task.jobs.length < task.limit
  )
    html += '<p>可用额度不足以预留下一轮。</p>';
  html +=
    '<small>按提案回报汇总，含判题失败的提交。分项费用按请求模型的配置费率估算，不是供应商账单。</small>';
  return { html: `<section class="generation-usage">${html}</section>`, rounds };
}
