import { $, api, btn, esc, field, fmt, json, modal, short, table } from './ui.js';
import { raw } from './problem.js';
import { dispatch, verdict } from './report.js';
import { caution, record } from './experiment.js';
import { usageReport } from './usage.js';

const reasons = {
  limit: '达到提交上限',
  plateau: '连续多轮未改善',
  deadline: '已到截止时间',
  frozen: '竞赛冻结或结束',
  quota: '参赛身份配额耗尽',
  budget: '余量不足以预留下一轮预算',
  exhausted: '已遍历参数空间',
  retestLimit: '达到复测上限',
  retestStopped: '复测失败或取消，已停止搜索',
  noBaseline: '独立探索未取得满分版本，无法接力',
  noChallenger: '没有其他有效且仍有配额的接力身份',
  identityRevoked: '独立探索所需身份已撤销',
  unknown: '用量待核对，请勿重放生成请求',
};

export function bindRetest(jobs, project, relay = false) {
  const root = $('#retest-options'),
    mode = $('[name=autoRetest]'),
    base = $('[name=base]');
  let revision = 0;
  base.onchange = async () => {
    const current = ++revision;
    root.replaceChildren();
    if (!relay && mode.value !== 'on') return;
    const [id, language] = base.value.split(':');
    const job = jobs.find((j) => j.id === id);
    const live = () =>
      revision === current && root.isConnected && $('dialog').open && $('#project').value === project;
    root.textContent = '正在查找匹配的本地节点…';
    try {
      const { nodes, total } = await api('researchnodes', {
        arena: language ? id : job.arena,
        language: language || job.language,
      });
      if (!live()) return;
      if (!nodes.length) {
        root.textContent = '没有可用的本地节点。请检查节点状态后重新开启。';
        return;
      }
      root.innerHTML =
        field(
          'retestNode',
          '固定本地节点',
          null,
          nodes.map((n) => [n.id, `${n.name} · ${n.busy ? '执行中' : '空闲'}`]),
        ) +
        '<label>复测上限（组）<input name="retestLimit" type="number" required min="1" max="10" value="3"></label>' +
        `<p>每组交替对照四轮，共 ${total} 次执行，不含重试。达到上限即停止搜索。只筛选，不自动终测或归档。</p>`;
      if (relay) return;
      root.insertAdjacentHTML(
        'beforeend',
        '<small>需要单种子，且仅优化耗时。可手动编辑上方参数，或点击：</small><button type="button" id="retest-config">只保留首个种子，移除权重并改用 ms</button>',
      );
      $('#retest-config').onclick = () => {
        const input = $('[name=config]');
        try {
          const config = JSON.parse(input.value);
          config.seeds = [config.seeds?.[0] ?? 0];
          delete config.weights;
          config.objective = 'ms';
          input.value = json(config);
          $('#issue').textContent = '';
        } catch (err) {
          $('#issue').textContent = err.message;
        }
      };
    } catch (err) {
      if (live()) root.textContent = err.message;
    }
  };
  if (relay) return base.onchange();
  mode.onchange = base.onchange;
}

const outcomes = {
  ...caution,
  baseline: '设为首个基准',
  faster: '晋级',
  memory: '峰值内存增加',
  identical: '重复版本，跳过',
  failed: '正式评测未满分通过',
  stopped: '复测中止',
  slower: '同环境初测更慢',
  tie: '同环境初测持平',
};

export function screenReport(task) {
  const s = task.screen;
  const rows = task.history.map(({ id, scores, review: r }, i) => [
    i + 1,
    esc(short(id)),
    fmt(scores?.ms),
    r.base ? esc(short(r.base)) : '—',
    r.reduction == null ? '—' : `${fmt(r.reduction)}% · ${r.wins}/4`,
    esc(outcomes[r.outcome]),
    r.experiment ? btn('retestDetail', '复测详情', r.experiment) : '—',
  ]);
  const waiting = s.pending
    ? btn('retestDetail', '查看待结算复测', s.pending)
    : s.waitingNode
      ? '等待原节点及环境恢复'
      : s.interrupted
        ? btn('retestDetail', '查看中断记录', s.interrupted)
        : '';
  return `<h3>固定节点复测 · ${esc(s.nodeName)}</h3>
    <p>已用 ${s.used}/${task.retest.limit} 组 · 连续未改善 ${s.stale}/${task.patience} 轮 ${waiting}</p>
    <p>当前基准：${s.leader ? esc(short(s.leader)) : '尚无满分版本'} ${s.recommendFinal ? btn('final', '独立终测', s.leader) : ''}</p>
    <p>只有四轮稳定提速、中位降幅至少 5% 且峰值内存未增加才晋级。单次正式成绩仅供探索。</p>
    ${task.reason ? `<p role="status">${esc(reasons[task.reason] ?? task.reason)}</p>` : ''}
    ${table(['轮次', '候选', '初测 (ms)', '对照', '降幅 · 胜场', '判定', '证据'], rows, '暂无已结算轮次')}
    ${task.strategy === 'agent' ? '' : raw('完整配置与实验历史', task)}`;
}

export async function retestDetail(id) {
  modal('复测详情', '<div id="retest-detail">正在读取复测记录…</div>');
  const root = $('#retest-detail');
  try {
    const run = await api('experiment', { id });
    if (!root.isConnected || !$('dialog').open) return;
    root.innerHTML =
      record(run) + (run.progress ? dispatch(run.progress) + btn('retestDetail', '刷新进度', id) : '');
  } catch (err) {
    root.textContent = err.message;
  }
}

export function agentReport(task, jobs, people = []) {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const usage = usageReport(task, byId, people);
  const rounds = new Map(task.jobs.map((id, i) => [id, i + 1]));
  const best = task.analysis?.best;
  const rows = task.jobs.map((id, i) => {
    const job = byId.get(id);
    const columns = usage.rounds.get(i + 1) ?? ['未记录', '—', '—', '—'];
    if (!job) return [i + 1, esc(short(id)), '—', '记录缺失', '—', '—', ...columns];
    const parents = job.parents.map((p) => {
      if (!rounds.has(p)) return esc(short(p));
      const parent = byId.get(p);
      const repair = parent?.state === 'failed' && parent.owner === job.owner;
      if (task.relay && parent && parent.owner !== job.owner) return '接力 #' + rounds.get(p);
      return (repair ? '修正 ' : '派生 ') + '#' + rounds.get(p);
    });
    return [
      i + 1,
      esc(short(id)),
      esc(job.name),
      verdict(job),
      fmt(job.scores?.score),
      parents.join('、') || '—',
      ...columns,
    ];
  });
  return `<p>失败源码反馈：${task.repairFailures ? '已开启，仅限本人上次失败版本' : '已关闭'} · 已提交 ${rows.length}/${task.limit}</p>
    ${task.screen ? screenReport(task) : task.reason ? `<p role="status">${esc(reasons[task.reason] ?? task.reason)}</p>` : ''}
    <p>${best?.scores ? `${task.screen ? '初测最优' : '当前最优'}：第 ${rounds.get(best.id)} 轮 · 加权目标值 ${fmt(best.value)}` : '暂无通过评测并纳入分析的版本'}</p>
    ${usage.html}
    ${table(['轮次', '版本', '参赛者', '结果', '得分', '来源', '请求模型', '输入 / 输出', 'Token', 'µUSD'], rows, '尚无提交')}
    ${raw('完整配置与实验历史', task)}`;
}
