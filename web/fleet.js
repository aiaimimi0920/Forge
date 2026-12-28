import { bar, btn, esc, field, modal, short, table } from './ui.js';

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
  if (age == null) return '尚未轮询';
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

export function nodeTable(w, projects) {
  const nodes = w.runners || [];
  const jobs = new Set(w.jobs.map((j) => j.id));
  const name = (id) => projects.find((p) => p.id === id)?.name || short(id);
  return (
    bar(
      '算力节点 · ' +
        ['busy', 'idle', 'offline', 'paused', 'untrusted']
          .map((key) => [key, nodes.filter((n) => n.status === key).length])
          .filter(([key, count]) => count || key === 'idle' || key === 'busy')
          .map(([key, count]) => `${count} ${status[key]}`)
          .join(' · '),
    ) +
    table(
      ['节点', '状态', '当前租约 / 上次轮询', '通过 / 已评用例', '语言 / 内存上限', '共享范围', '调度'],
      nodes.map((n) => {
        const own = n.scope === w.project.id;
        const shares = n.sharedProjects || [];
        return [
          esc(n.name),
          (status[n.status] || '未知') +
            (n.busy && n.paused ? ' · 停领中' : '') +
            (n.inventory?.recovering && n.status === 'idle'
              ? '<br><small>通信恢复中 · 短用例优先</small>'
              : ''),
          activity(n, jobs) + pressureInfo(n) + startupInfo(n),
          history(n.recent),
          esc(n.languages.join(' / ')) + '<br><small>' + esc(n.memoryMB) + ' MB</small>',
          !own
            ? '来自 ' + esc(name(n.scope))
            : shares.length
              ? shares.map((id) => esc(name(id))).join('、')
              : '仅本项目',
          own && n.location === 'local' && n.trusted ? btn('dispatch', '调度设置', n.id) : '—',
        ];
      }),
      '尚无算力节点',
    ) +
    '<small>节点上报资源压力，或近 2 分钟最近 3 次容器启动中至少 2 次达到 4 秒时，优先让其他空闲本地节点领取。两项均不计入成绩。</small><br>' +
    '<small>统计本项目最近 20 次评测。平均用时从领取到回报，重派次数计入最终回报的节点。旧记录只计用例数。</small>'
  );
}

export function configureNode(w, projects, id, mutate) {
  const n = w.runners.find((node) => node.id === id);
  const list = w.project.public ? [] : projects.filter((p) => !p.public && p.id !== w.project.id);
  const modes = [
    ['run', '正常领取'],
    ['pause', '暂停新任务'],
  ];
  const shares = n.sharedProjects || [];
  return modal(
    '调度设置 · ' + n.name,
    field('mode', '领取状态', null, n.paused ? modes.reverse() : modes) +
      list
        .map((p) => {
          const options = [
            ['deny', '不共享'],
            ['allow', '允许领取'],
          ];
          return field(
            p.id,
            p.name + ' · ' + short(p.id),
            null,
            shares.includes(p.id) ? options.reverse() : options,
          );
        })
        .join('') +
      '<small>允许后，节点能读取该私有项目分派的源码和隐藏用例。停领不会中断当前任务。</small>',
    (data) =>
      mutate('dispatch', {
        id,
        project: n.scope,
        revision: n.dispatchRev || 0,
        paused: data.mode === 'pause',
        sharedProjects: list.filter((p) => data[p.id] === 'allow').map((p) => p.id),
      }),
    '保存调度',
  );
}
