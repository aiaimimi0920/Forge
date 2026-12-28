import { $, api, esc, fmt, short } from './ui.js';
import { raw } from './problem.js';
import { executionView } from './execution.js';
import { guidance, hotspots, mismatch, personalBests, recentTrend } from './feedback.js';

const states = {
  queued: '排队中',
  running: '评测中',
  waiting: '等待调度',
  done: '已完成',
  cancelled: '已取消',
  failed: '未通过',
  ok: '通过',
  wrong: '答案错误',
  timeout: '运行超时',
  memory: '内存超限',
  output: '输出超限',
  runtime: '运行错误',
  compile: '编译错误',
  infra: '执行环境异常',
};
const stages = { dev: '开发测试', official: '正式评测', final: '独立终测' };
const status = (key) =>
  `<strong class="${['ok', 'done'].includes(key) ? 'good' : ['queued', 'running', 'waiting', 'cancelled'].includes(key) ? '' : 'bad'}">${esc(states[key] ?? key)}</strong>`;
const outcome = (j) =>
  j.state === 'running' && j.progress?.inFlight === 0 ? 'waiting' : j.failure || j.state;
export const verdict = (j) => status(outcome(j));
export const verdictText = (j) => states[outcome(j)] ?? outcome(j);
const active = (j) => ['running', 'queued'].includes(j.state);

const waiting = {
  unavailable: '当前调度范围内没有受信任的节点，请联系管理员接入。',
  mismatch: '没有节点满足本题的运行要求，请联系管理员核对配置。',
  paused: '匹配的节点已暂停，请联系管理员恢复调度。',
  offline: '匹配的节点离线，等待节点重新连接。',
  environment: '在线节点未上报匹配的评测环境，请联系管理员核对镜像和依赖。',
  busy: '匹配的节点都在忙，等待空闲。',
  ready: '有可用节点，等待领取。',
};

export function dispatch(p) {
  if (!p) return '';
  const hints = [];
  if (p.inFlight) hints.push(`${p.inFlight} 个节点执行中`);
  if (p.retrying) hints.push(`${p.retrying} 个测试点正在重评`);
  if (p.retries) hints.push(`累计重试 ${p.retries} 次`);
  if (p.renewalDue) hints.push('有测试点待续约');
  const issues = [];
  if (p.overdue) issues.push(`${p.overdue} 个测试点未按时回报`);
  if (p.infraPending) issues.push(`${p.infraPending} 个测试点遇到执行环境异常`);
  const note = issues.length ? `${issues.join('，')}，等待调度器核对重试次数。无需重新提交。` : '';
  const text = [hints.join(' · '), note, waiting[p.waiting]].filter(Boolean);
  return text.map((line) => `<p class="dim">${esc(line)}</p>`).join('');
}

function summary(j) {
  const early = j.state === 'failed' && j.failure !== 'infra' && j.completed < j.total;
  const result = (early ? '评测已提前结束，进度包含失败点。' : '') + guidance(j);
  const queue =
    Number.isSafeInteger(j.queueMs) && j.queueMs >= 0
      ? `<span>${j.state === 'queued' ? '已排队' : '首次领取前排队'} ${fmt(j.queueMs / 1000)} 秒</span>`
      : '';
  return `<div class="actions"><b>${esc(stages[j.stage])}</b><code>${short(j.id)}</code>${verdict(j)}
    <span>已处理 ${j.completed}/${j.total}</span>${queue}
    ${j.scores ? `<b>得分 ${fmt(j.scores.score)}</b> · 加权耗时 ${fmt(j.scores.ms)} ms` : ''}</div>
    <progress max="${j.total}" value="${j.completed}" aria-label="已处理测试点"></progress>
    ${dispatch(j.progress)}${executionView(j)}${result ? `<p class="dim">${result}</p>` : ''}`;
}

const labels = {
  score: '得分',
  ms: '加权耗时 ms',
  memory: '峰值内存 KiB',
  cpu: 'CPU ms',
  p95: '加权 P95 ms',
  p99: '加权 P99 ms',
  jitter: '抖动 ms',
};
const number = (n) => (Math.abs(n) > 0 && Math.abs(n) < 0.001 ? n.toExponential(2) : fmt(n));

function comparison({ best, delta, improved, key }, restore, pair, neutralTiming) {
  if (!best) return '<td>—</td><td>—</td>';
  const neutral = neutralTiming && ['ms', 'cpu', 'p95', 'p99', 'jitter'].includes(key);
  const change =
    delta === 0
      ? '持平'
      : `<span class="${neutral ? '' : improved ? 'good' : 'bad'}">${delta > 0 ? '+' : '−'}${number(Math.abs(delta))}</span>`;
  const id = esc(short(best.id));
  const link = restore
    ? `<button type="button" class="link" data-restore="${esc(best.id)}" aria-label="载入版本 ${id}">${id}</button>`
    : id;
  return `<td>${number(best.value)}${pair ? '' : `<small>${link}</small>`}</td><td>${change}</td>`;
}

export function metricTable(rows, { pair = false, restore = false, neutralTiming = false } = {}) {
  const compare = rows.some((r) => r.best);
  return `<table class="metrics" aria-label="评测指标"><thead><tr><th>指标</th><th>${pair ? '候选' : '本次'}</th>${compare ? `<th>${pair ? '基准' : '历史最佳'}</th><th>差值</th>` : ''}</tr></thead>
    <tbody>${rows.map((r) => `<tr><td>${esc(labels[r.key] ?? r.key)} ${r.direction === 'min' ? '↓' : '↑'}</td><td>${number(r.value)}</td>${compare ? comparison(r, restore, pair, neutralTiming) : ''}</tr>`).join('')}</tbody></table>`;
}

function trend(j, history) {
  const runs = recentTrend(j, history);
  if (!runs.length) return '';
  const max = Math.max(0.001, ...runs.map((r) => r.scores.ms));
  return `<details class="trend"><summary>最近 ${runs.length} 次通过记录 · 从早到晚</summary>
    <table class="metrics"><thead><tr><th>提交</th><th>得分</th><th>耗时 ms</th><th>内存 KiB</th></tr></thead>
    <tbody>${runs.map((r) => `<tr><td>${r.id === j.id ? '本次' : esc(short(r.id))}</td><td>${number(r.scores.score)}</td><td>${number(r.scores.ms)}<meter min="0" max="${max}" value="${r.scores.ms}" aria-label="加权耗时"></meter></td><td>${number(r.scores.memory)}</td></tr>`).join('')}</tbody></table></details>`;
}

function metrics(j, history, objectives, restore) {
  const rows = personalBests(j, history, objectives);
  if (!rows.length) return '';
  const compare = rows.some((r) => r.best);
  const groups = Object.entries(j.groups ?? {});
  const groupScores =
    groups.length > 1 || (groups.length && groups[0][0] !== 'default')
      ? `<details><summary>分组得分 · ${groups.length}</summary>${groups.map(([name, score]) => `<p>${esc(name)} · ${fmt(score)}</p>`).join('')}</details>`
      : '';
  return `${metricTable(rows, { restore })}
    <p class="dim">${compare ? '同场、同阶段、同语言，逐项比较此前最佳值。差值为本次减去最佳值。' : '暂无同场、同阶段、同语言的历史通过成绩。'}↑ 越高越好，↓ 越低越好。${compare && restore ? '点击历史编号载入对应源码。' : ''}</p>
    ${trend(j, history)}
    <details><summary>如何理解这些指标？</summary><p>单点耗时取重复运行的中位数。得分、耗时、CPU 和分位数按测试点权重平均，内存取最大值。不同节点的计时可能有波动，单次变化不代表稳定提速。</p></details>${groupScores}`;
}

function outputs(expected, actual) {
  const { clipped, index, reason } = mismatch(expected, actual);
  return `${index ? `<p class="bad">按空白分隔，第 ${index} 项${reason}。</p>` : ''}
    <div class="split"><div>预期输出<pre>${esc(expected ?? '见题面')}</pre></div>
    <div>实际输出${clipped ? '（可能截断）' : ''}<pre>${esc(actual)}</pre></div></div>`;
}

function highlights(rows) {
  const hints = hotspots(rows).map(
    ({ label, index, count, value, unit }) =>
      `${label} #${index + 1}${count > 1 ? ` 等 ${count} 点并列` : ''}（${number(value)} ${unit}）`,
  );
  return hints.length ? `<p>本页通过点：${hints.join(' · ')}</p>` : '';
}

function point(d, c) {
  const wrong = d.status === 'wrong' && d.diagnostic?.startsWith('actual: ');
  const actual = wrong ? d.diagnostic.slice(8) : '';
  return `<details ${d.status === 'ok' ? '' : 'open'}><summary>测试点 #${d.index + 1}　${status(d.status)}　${d.status === 'ok' ? `中位耗时 ${fmt(d.ms)} ms · 峰值内存 ${fmt(d.memory)} KiB` : ''}</summary>
    ${c ? `输入<pre>${esc(c.input)}</pre>` : ''}
    ${
      wrong
        ? outputs(c?.expected, actual)
        : d.diagnostic
          ? `<pre>${esc(d.diagnostic)}</pre>`
          : d.status === 'ok'
            ? `<p>得分 ${fmt(d.score)} · CPU ${fmt(d.cpu)} ms · P95 ${fmt(d.p95)} ms · P99 ${fmt(d.p99)} ms</p>`
            : ''
    }</details>`;
}

// One read at a time; never replay a submission when a status request fails.
export function watch(root, job, { history, objectives, onFinish, onProgress, onRestore, fresh = false }) {
  let timer,
    resumeAt,
    latest = job,
    offset = 0,
    findFailure = true;
  const live = () => root.isConnected && $('dialog').open;
  const dialog = $('dialog');
  const close = () => clearTimeout(timer);
  dialog.addEventListener('close', close, { once: true });
  root.innerHTML = summary(job);
  async function read() {
    if (!live()) return;
    try {
      const j = await api('job', { id: job.id, offset, poll: true });
      if (!live()) return;
      latest = j;
      if (active(j)) {
        onProgress?.(j);
        root.innerHTML = summary(j);
        // Insert at most one early status read. Deduct its round trip from
        // the normal interval without stacking reads on a slow connection.
        let delay = 2000;
        if (resumeAt != null) {
          delay = Math.max(250, resumeAt - performance.now());
          resumeAt = undefined;
        } else if (fresh && j.total === 1 && (j.progress?.inFlight || j.progress?.waiting === 'ready')) {
          fresh = false;
          resumeAt = performance.now() + delay;
          delay = 1200;
        }
        timer = setTimeout(read, delay);
        return;
      }
      dialog.removeEventListener('close', close);
      const rows = j.details ?? [];
      const failed = rows.find((d) => d.status !== 'ok');
      if (findFailure && j.stage === 'dev' && j.state === 'failed' && !failed && j.next != null) {
        offset = j.next;
        return read();
      }
      findFailure = false;
      let test,
        warning = '';
      if (failed && j.stage === 'dev') {
        // Same version and ordering as casesFor(dev), including paginated shards.
        try {
          const p = await api('problem', { id: j.version, offset: failed.index, limit: 1 });
          test = p.cases[0];
        } catch (e) {
          warning = `<p role="alert">测试输入读取失败：${esc(e.message)}</p>`;
        }
      }
      if (!live()) return;
      root.innerHTML =
        summary(j) +
        warning +
        metrics(j, history, objectives, !!onRestore) +
        (j.stage === 'dev'
          ? highlights(rows) +
            [...rows]
              .sort((a, b) => Number(b === failed) - Number(a === failed))
              .map((d) => point(d, d === failed ? test : null))
              .join('')
          : '<p class="dim">隐藏测试不展示输入与预期输出。</p>') +
        (j.validation
          ? `<p>终测得分 ${fmt(j.validation.final.score)} · 泛化得分 ${fmt(j.validation.general.score)}</p>`
          : '') +
        `<div class="actions">${offset ? '<button type="button" class="prev">上一页</button>' : ''}
        ${j.next != null ? '<button type="button" class="next">下一页</button>' : ''}</div>` +
        raw('详细报告 · JSON', j);
      for (const btn of root.querySelectorAll('[data-restore]'))
        btn.onclick = async () => {
          try {
            await onRestore(btn.dataset.restore);
          } catch (e) {
            if (live() && btn.isConnected) $('#issue').textContent = e.message;
          }
        };
      for (const btn of root.querySelectorAll('.prev, .next'))
        btn.onclick = () => {
          offset = btn.classList.contains('prev') ? Math.max(0, offset - 50) : j.next;
          root.innerHTML = summary(j);
          read();
        };
      if (onFinish) {
        onFinish(j);
        onFinish = null;
      }
    } catch (e) {
      if (!live()) return;
      resumeAt = undefined;
      fresh = false;
      root.innerHTML =
        '<p class="dim">上次读取的进度（未更新）</p>' +
        summary(latest) +
        `<p role="alert">报告读取失败：${esc(e.message)}</p><button type="button">重新读取结果</button>`;
      root.querySelector('button').onclick = () => {
        root.querySelector('button').disabled = true;
        read();
      };
    }
  }
  read();
}
