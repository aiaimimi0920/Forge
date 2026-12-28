import { $, api, btn, esc, modal, short, table } from './ui.js';
import { dispatch, verdict } from './report.js';
import { executionView } from './execution.js';

const heartbeat = (d) =>
  ({ online: '在线', stale: '心跳超时', failed: '异常退出', stopped: '已停止' })[d?.status] ?? '未上报';
const warnings = {
  incomplete: '任务记录不完整，请核对关联场次和提交',
  unconfirmed: '用量待核对',
  stale: 'Director 心跳超时',
  failed: 'Director 异常退出',
  closing: '等待收尾',
  queue: '排队已满 1 分钟',
  quiet: '长时间无新结果或检查点',
};
function attention(r) {
  const list = r.alerts?.map((code) => warnings[code]).filter(Boolean);
  return list?.length ? `<span class="bad" role="alert">${esc(list.join(' · '))}</span>` : '';
}
const stages = {
  unknown: '生成用量待核对',
  paused: '已暂停',
  done: '已结束',
  cancelled: '已取消',
  closing: '已截止或冻结，等待收尾',
  scheduled: '等待场次开始',
  inflight: '已预留，等待生成回执',
  retest: '固定节点复测',
  judging: '正式评测',
  settle: '等待结算',
  node: '等待原复测环境',
  next: '等待推进下一步',
};

export function researchTable(tasks, state) {
  const count = tasks.filter((t) => t.alerts?.length).length;
  const summary = count ? `<p role="status">${count} 个任务需要关注，打开运行详情查看原因。</p>` : '';
  return (
    summary +
    table(
      ['策略', '任务', '状态', 'Director', '提交', '已占用 Token', '已占用 µUSD', '操作'],
      tasks.map((t) => {
        if (t.alerts?.includes('incomplete'))
          return ['—', short(t.id), attention(t), heartbeat(t.director), '—', '—', '—', '请先核对记录'];
        return [
          (t.relay ? '接力' : t.strategy) + (t.screen ? ` · 复测 ${t.screen.used}/${t.retest.limit}` : ''),
          short(t.id),
          (stages[t.state] ?? state(t.state)) + (t.alerts?.length ? '<br>' + attention(t) : ''),
          btn('researchstatus', heartbeat(t.director) + ' · 运行详情', t.id, 'link'),
          t.jobs.length + '/' + t.limit,
          t.spentTokens,
          t.spentMicros,
          btn('task', '分析', t.id) +
            (t.strategy === 'agent' ? btn('researchcheck', '启动检查', t.id) : '') +
            (t.state === 'active'
              ? btn('pause', '暂停', t.id) +
                (t.strategy !== 'agent' && t.director?.status !== 'online' ? btn('tick', '推进', t.id) : '')
              : t.state === 'paused'
                ? btn('resume', '继续', t.id)
                : '') +
            (['active', 'paused'].includes(t.state) ? btn('stop', '取消', t.id, 'danger') : ''),
        ];
      }),
    )
  );
}

function guidance(r) {
  if (r.phase === 'unknown') return '先核对服务请求与实际用量，禁止重放生成。';
  if (r.reservedUntil)
    return '已有生成许可，切勿重复调用模型。许可截止：' + new Date(r.reservedUntil).toLocaleString();
  if (r.state === 'paused') return '继续任务后需重新启动 director；暂停不撤回已经发出的请求。';
  if (r.state !== 'active') return '';
  if (r.phase === 'closing') return '任务不再接受新一轮生成，请核对最终状态。';
  if (r.director?.status === 'online') return '心跳只表示进程最近有联系，不代表生成或判题成功。';
  if (!r.director) return '未收到心跳。手动推进或旧客户端不会上报，请先确认是否已有进程。';
  return '心跳超时不代表进程已退出。已入队的提交和复测无需重交。';
}

function recovery(r) {
  if (
    r.state !== 'active' ||
    r.reservedUntil ||
    ['unknown', 'closing'].includes(r.phase) ||
    !['stale', 'failed', 'stopped'].includes(r.director?.status)
  )
    return '';
  const cmd = `node tools/director.js ${esc(r.id)}`;
  return (
    '<h3>在原主机接续</h3><p>先确认原进程已停止。以下命令不会在网页中执行。</p>' +
    (r.strategy === 'agent'
      ? `<p>先只读检查。若提示上一轮待结算，接续时会先处理原任务：</p><pre>${cmd} --check</pre>`
      : '') +
    `<p>确认授权后接续原任务，后续轮次可能消耗预算：</p><pre>${cmd}</pre>`
  );
}

function progressNote(r) {
  if (!['judging', 'retest'].includes(r.phase)) return '';
  const work = r.pair ?? r.latest;
  const p = work.progress;
  const age =
    r.idleSeconds == null
      ? ''
      : work.state === 'queued'
        ? `已排队 ${r.idleSeconds} 秒。`
        : `自首次领取或最近结果、检查点起已过 ${r.idleSeconds} 秒。`;
  let hint = '';
  if (['offline', 'environment', 'paused', 'mismatch', 'unavailable'].includes(p.waiting))
    hint = r.pair ? '请恢复原复测节点和环境，不要换机重交。' : '请在“节点与授权”核对匹配的算力节点。';
  else if (p.overdue || p.infraPending) hint = '等待调度器处理失效租约或执行异常，不要重复提交。';
  else if (r.alerts?.includes('quiet') || r.alerts?.includes('queue'))
    hint = p.inFlight
      ? '仍有有效租约，请先核查执行进程，不要重复提交。'
      : '请检查队列占用和节点领取情况，无需重新提交。';
  return `<p>${esc(age + hint)}</p>`;
}

function work(title, item) {
  if (!item) return '';
  return (
    `<h3>${title} · ${esc(short(item.id))}</h3>` +
    verdict(item) +
    `　${item.completed} / ${item.total}` +
    dispatch(item.progress) +
    executionView(item)
  );
}

export function statusView(r) {
  const seen = r.director ? ' · 最后心跳 ' + new Date(r.director.seen).toLocaleString() : '';
  return (
    `<strong>${esc(stages[r.phase])}</strong> · 已提交 ${r.submitted} 次 · 已结算 ${r.settled} 轮
    <p>Director ${heartbeat(r.director)}${esc(seen)}</p>` +
    attention(r) +
    progressNote(r) +
    `<p class="dim">${esc(guidance(r))}</p>` +
    (r.pinned ? `<p>指定复测节点：${esc(r.pinned)}</p>` : '') +
    work('复测进度', r.pair) +
    work('最近提交', r.latest) +
    recovery(r)
  );
}

export function openResearchStatus(id) {
  modal(
    '研发运行详情 · ' + short(id),
    '<div id="research-status" aria-live="polite">正在读取运行状态…</div>',
  );
  const root = $('#research-status'),
    dialog = $('dialog');
  let timer;
  const live = () => root.isConnected && dialog.open;
  dialog.addEventListener('close', () => clearTimeout(timer), { once: true });
  async function refresh() {
    if (!live()) return;
    try {
      const data = await api('researchstatus', { id });
      if (!live()) return;
      root.innerHTML = statusView(data);
      if (
        data.state === 'active' ||
        data.director?.status === 'online' ||
        (data.reservedUntil && data.phase !== 'unknown')
      )
        timer = setTimeout(refresh, 5000);
    } catch (err) {
      if (!live()) return;
      root.textContent = '读取失败：' + err.message;
      root.insertAdjacentHTML('beforeend', btn('researchstatus', '重新读取', id));
    }
  }
  return refresh();
}
