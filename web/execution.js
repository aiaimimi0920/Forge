import { esc, fmt, short } from './ui.js';

export const mixedExecution = (execution) => execution?.nodes > 1 || !!execution?.mixedEnvironments;

export function timingNote(info, base, candidate) {
  const mixed = [base, candidate].flatMap((j, i) =>
    mixedExecution(j.execution) ? [i ? '候选' : '基准'] : [],
  );
  const placement = {
    same: '两次使用同一节点，上报环境一致。',
    differentNode: '两次使用不同节点，耗时差异可能来自机器性能。',
    differentEnvironment: '两次使用同一节点，但上报环境不同。',
    mixed: `${mixed.length ? mixed.join('和') : '至少一个'}版本有多个执行节点或运行环境，不能把耗时变化直接归因于代码。`,
    unknown: '执行记录不足，无法确认两次是否在相同条件下运行。',
  }[info.placement];
  const policy = [info.pinned && '固定节点', info.warmup && '每点预热 1 次'].filter(Boolean);
  const setup = policy.length ? `${policy.join('，')}。` : '';
  if (info.repeat === 1) return `${placement}${setup}每个测试点仅运行 1 次，无法估计抖动。`;
  const ms = (n) => (Number.isFinite(n) ? `${n > 0 && n < 0.001 ? '<0.001' : fmt(n)} ms` : '数据不足');
  return `${placement}${setup}每点配置 ${info.repeat} 次计时，耗时取中位数后加权。抖动（单点标准差的加权平均）：基准 ${ms(info.jitter.base)}，候选 ${ms(info.jitter.candidate)}。同一节点也会受负载影响。`;
}

function timingHint(execution) {
  if (!mixedExecution(execution)) return '';
  const mixed = execution.mixedEnvironments ? '，且上报的运行环境不同' : '';
  return `已处理的测试点来自 ${execution.nodes} 个节点${mixed}。耗时差异不能单独证明算法提速。`;
}

export function executionView({ execution, dispatch }) {
  const message = timingHint(execution);
  const hint = message ? `<p class="dim">${esc(message)}</p>` : '';
  if (!dispatch) return hint;
  const { nodes, handoffs } = dispatch;
  const names = new Map(nodes.map((n) => [n.id, n.name || '未知节点']));
  const label = (id) => esc(names.get(id));
  const routeLabel = (id) => `${label(id)} (${esc(short(id))})`;
  const rows = nodes.map((n) => {
    const pending =
      [
        n.active && '执行中',
        n.overdue && `回报超时 ${n.overdue}`,
        n.infraPending && `环境异常 ${n.infraPending}`,
      ]
        .filter(Boolean)
        .join(' · ') || '—';
    const faults = n.startupTimeouts ? `<small>累计启动超时 ${esc(n.startupTimeouts)} 次</small>` : '';
    return `<tr><td>${label(n.id)}<small>${esc(short(n.id))}</small>${faults}</td>
      <td>${pending}</td><td>${n.completed ? `${n.passed} / ${n.completed}` : '—'}</td></tr>`;
  });
  const routes = handoffs.map(({ from, to, reason, count }) => {
    const cause = reason === 'expired' ? '租约到期' : '环境异常';
    const target = from === to ? '原节点重试' : `→ ${routeLabel(to)}`;
    return `<p>${cause} · ${routeLabel(from)} ${target} · ${count} 次</p>`;
  });
  return `${hint}<section class="dispatch"><table aria-label="执行节点">
    <thead><tr><th>执行节点</th><th>当前状态</th><th>通过 / 已处理</th></tr></thead>
    <tbody>${rows.join('')}</tbody></table>${routes.join('')}</section>`;
}
