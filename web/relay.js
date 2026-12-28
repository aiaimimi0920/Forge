import { $, esc, field, modal, short, show, table } from './ui.js';
import { bindRetest } from './research.js';

const split = (...rows) => `<div class="split">${rows.join('')}</div>`;
const count = (name, title, value = '') => field(name, title, value, 'number');

export function openRelay(w, mutate) {
  const starts = w.arenas.flatMap((a) => {
    if (a.sharing !== 'collab' || a.frozen || (a.end && a.end <= Date.now())) return [];
    const v = w.versions.find((v) => v.id === a.version);
    if (v?.type !== 'standard' || v.objectives.ms !== 'min') return [];
    return v.languages.map((lang) => [a.id + ':' + lang, `${a.title} / ${lang} · ${short(a.id)}`]);
  });
  if (!starts.length) return show('暂无协作场次', '请先为以 ms 最小化为目标的标准题创建“协作研发”场次。');
  const people = w.people.filter((p) => p.role === 'agent' && !p.revoked);
  if (people.length < 2) return show('参赛身份不足', '请先在本项目签发至少两个有效的 agent 身份。');
  const options = people.map((p) => [p.id, `${p.name} · ${short(p.id)}`]);
  let size = 0;
  modal(
    '多 Agent 接力优化',
    '<p>从题面独立作答，再由其他身份接手当前基准。独立阶段仅隔离提案参考，不改变协作场次的源码读取权限。</p>' +
      field('base', '协作场次与语言', null, starts) +
      '<div id="relay-agents"></div><div class="actions"><button type="button" id="relay-add">增加参与者</button><button type="button" id="relay-remove">移除末位</button></div>' +
      split(
        count('independentRounds', '每人独立次数', 1),
        count('limit', '总提交上限', 6),
        count('patience', '连续未改善上限', 3),
        count('minutes', '时限（分钟）', 60),
      ) +
      '<div id="retest-options"></div><h3>生成预算</h3><small>仅填写已批准的额度。创建任务不会启动外部服务，仍需单独授权并运行 director。</small>' +
      split(
        count('tokens', '总 Token'),
        count('callTokens', '单次 Token'),
        count('micros', '总费用（µUSD）'),
        count('callMicros', '单次费用（µUSD）'),
      ) +
      '<p id="relay-min" class="dim"></p>',
    (d) => {
      if (!d.retestNode) throw Error('请先选择可用的复测节点');
      const [arena, language] = d.base.split(':');
      const agents = Array.from({ length: size }, (_, i) => ({
        id: d['agent' + i],
        model: d['model' + i],
        strategy: d['plan' + i],
      }));
      return mutate('research', {
        arena,
        language,
        agents,
        strategy: 'agent',
        relay: true,
        objective: 'ms',
        seeds: [0],
        independentRounds: Number(d.independentRounds),
        limit: Number(d.limit),
        patience: Number(d.patience),
        minutes: Number(d.minutes),
        tokens: Number(d.tokens),
        callTokens: Number(d.callTokens),
        micros: Number(d.micros),
        callMicros: Number(d.callMicros),
        retest: { node: d.retestNode, limit: Number(d.retestLimit) },
      });
    },
    '创建接力任务',
  );
  const list = $('#relay-agents'),
    add = $('#relay-add'),
    remove = $('#relay-remove');
  function update() {
    add.disabled = size >= Math.min(10, people.length);
    remove.disabled = size <= 2;
    const opening = size * Number($('[name=independentRounds]').value);
    $('#relay-min').textContent =
      opening > 10
        ? '独立探索总次数不能超过 10 次，请减少参与者或轮数。'
        : `独立探索 ${opening} 次。含首次接力，请预留至少 ${opening + 1} 次提交和调用预算、${opening} 组复测。达到停滞上限会提前结束。`;
  }
  add.onclick = () => {
    const i = size++;
    const used = new Set(Array.from(list.querySelectorAll('select'), (s) => s.value));
    list.insertAdjacentHTML(
      'beforeend',
      '<section>' +
        split(field('agent' + i, `参与者 ${i + 1}`, null, options), field('model' + i, '模型名或 auto')) +
        field('plan' + i, '探索策略', ['优先降低算法复杂度', '优先减少分配与重复计算'][i] ?? '') +
        '</section>',
    );
    list.lastElementChild.querySelector('select').value = people.find((p) => !used.has(p.id)).id;
    update();
  };
  remove.onclick = () => {
    list.lastElementChild.remove();
    size--;
    update();
  };
  $('[name=independentRounds]').oninput = update;
  add.click();
  add.click();
  bindRetest([], w.project.id, true);
}

export function relayReport(task, jobs) {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const opening = task.independentRounds * task.agents.length;
  const leader = byId.get(task.screen.leader);
  const phase = ['done', 'cancelled'].includes(task.state)
    ? '已结束'
    : task.history.length < opening
      ? '独立探索'
      : '接力改进';
  const rows = task.agents.map((p) => {
    const attempts = task.jobs.filter((id) => byId.get(id)?.owner === p.id);
    const wins = task.history.filter((h) => h.review.outcome === 'faster' && byId.get(h.id)?.owner === p.id);
    return [
      esc(byId.get(attempts[0])?.name ?? short(p.id)),
      esc(p.strategy),
      attempts.length,
      wins.length,
      leader?.owner === p.id ? '当前基准' : '—',
    ];
  });
  return (
    `<h3>多 Agent 接力 · ${phase}</h3><p>独立探索已结算 ${Math.min(opening, task.history.length)}/${opening} 次 · 接力已提交 ${Math.max(0, task.jobs.length - opening)} 次</p>` +
    table(['参与者', '策略', '提交', '复测晋级', '当前贡献'], rows)
  );
}
