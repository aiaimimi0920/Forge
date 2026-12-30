import { bar, btn, esc, short, table } from './ui.js';

const status = { idle: '空闲', busy: '执行中', offline: '离线', paused: '已暂停', untrusted: '未授信' };

function activity({ lease, busy, pollSecondsAgo: age }, jobs) {
  if (lease) {
    const remaining = lease.remainingSeconds;
    const warning = remaining <= (lease.duration === 45 ? 20 : 35) ? '待续约 · ' : '';
    const id = short(lease.job);
    // A lease can also belong to a draft verification, not a submission.
    const title = jobs.has(lease.job) ? btn('job', id, lease.job, 'link') : esc(id);
    return `<code>${title} #${esc(lease.index + 1)}</code><br><small>${warning}剩余 ${esc(remaining)} 秒</small>`;
  }
  if (busy) return '其他项目执行中';
  if (age == null) return '暂无快照';
  const elapsed =
    age < 60 ? `${age} 秒` : age < 3600 ? `${Math.floor(age / 60)} 分钟` : `${Math.floor(age / 3600)} 小时`;
  return `${esc(elapsed)}前`;
}

function history(recent) {
  if (!recent?.completed) return '—';
  const average = recent.averageMs == null ? '—' : (recent.averageMs / 1000).toFixed(2) + ' 秒';
  return `${esc(recent.passed)} / ${esc(recent.completed)}<br><small>平均 ${esc(average)} · 重派 ${esc(recent.retries)}</small>`;
}

function startupInfo(n) {
  const sample = n.inventory?.startup;
  if (n.status !== 'idle' || !sample) return '';
  const label = sample.delayed ? '容器启动偏慢' : '容器启动';
  return `<br><small>${label} · 平均 ${(sample.averageMs / 1000).toFixed(2)} 秒（${esc(sample.count)} 次）</small>`;
}

function pressureInfo(n) {
  if (n.status !== 'idle') return '';
  const resource = { cpu: 'CPU', memory: '内存', io: 'I/O' }[n.inventory?.pressure];
  return resource ? `<br><small>${esc(resource)} 压力较高</small>` : '';
}

export function nodeTable(w) {
  const nodes = w.units || [];
  const jobs = new Set(w.jobs.map((j) => j.id));
  return (
    bar(
      'Orch 计算单元 · ' +
        ['busy', 'idle', 'offline', 'paused', 'untrusted']
          .map((key) => [key, nodes.filter((n) => n.status === key).length])
          .filter(([key, count]) => count || key === 'idle' || key === 'busy')
          .map(([key, count]) => `${count} ${status[key]}`)
          .join(' · '),
    ) +
    table(
      ['Orch 计算单元', '状态', '任务 / 快照', '通过 / 已评用例', '语言 / 内存上限', '位置', '单元 ID'],
      nodes.map((n) => {
        return [
          esc(n.name) + (n.controllerOnline === false ? '<br><small>控制器待接管</small>' : ''),
          (status[n.status] || '未知') +
            (n.busy && n.paused ? ' · 停领中' : '') +
            (n.inventory?.recovering && n.status === 'idle'
              ? '<br><small>通信恢复中 · 短用例优先</small>'
              : ''),
          activity(n, jobs) + pressureInfo(n) + startupInfo(n),
          history(n.recent) +
            (n.estimateMicros == null ? '' : `<br><small>单点预估 ${esc(n.estimateMicros)} 微单位</small>`),
          esc(n.languages.join(' / ')) +
            '<br><small>' +
            esc(n.memoryMB) +
            ` MB · 槽位 ${esc(n.lease?.count ?? 0)}/${esc(n.slots ?? 1)}</small>`,
          n.location === 'local' ? '本地' : '云端',
          esc(n.id),
        ];
      }),
      '尚无算力节点',
    )
  );
}
