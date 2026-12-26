import { esc, fmt, short, table } from './ui.js';
import { raw } from './problem.js';
import { verdict } from './report.js';

const reasons = {
  limit: '达到提交上限',
  plateau: '连续多轮未改善',
  deadline: '已到截止时间',
  frozen: '竞赛冻结或结束',
  quota: '参赛身份配额耗尽',
  budget: '余量不足以预留下一轮预算',
  unknown: '用量待核对，请勿重放生成请求',
};

export function agentReport(task, jobs) {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const rounds = new Map(task.jobs.map((id, i) => [id, i + 1]));
  const best = task.analysis?.best;
  const rows = task.jobs.map((id, i) => {
    const job = byId.get(id);
    if (!job) return [i + 1, esc(short(id)), '—', '记录缺失', '—', '—'];
    const parents = job.parents.map((p) => {
      if (!rounds.has(p)) return esc(short(p));
      const parent = byId.get(p);
      const repair = parent?.state === 'failed' && parent.owner === job.owner;
      return (repair ? '修正 ' : '派生 ') + '#' + rounds.get(p);
    });
    return [
      i + 1,
      esc(short(id)),
      esc(job.name),
      verdict(job),
      fmt(job.scores?.score),
      parents.join('、') || '—',
    ];
  });
  return `<p>失败源码反馈：${task.repairFailures ? '已开启，仅限本人上次失败版本' : '已关闭'} · 已提交 ${rows.length}/${task.limit}</p>
    ${task.reason ? `<p role="status">${esc(reasons[task.reason] ?? task.reason)}</p>` : ''}
    <p>${best?.scores ? `当前最优：第 ${rounds.get(best.id)} 轮 · 加权目标值 ${fmt(best.value)}` : '暂无通过评测并纳入分析的版本'}</p>
    ${table(['轮次', '版本', '参赛者', '结果', '得分', '来源'], rows, '尚无提交')}
    ${raw('完整配置与实验历史', task)}`;
}
