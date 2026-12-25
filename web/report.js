import { $, api, esc, fmt, short } from './ui.js';
import { raw } from './problem.js';

const states = {
  queued: '排队中',
  running: '评测中',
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
  `<strong class="${['ok', 'done'].includes(key) ? 'good' : ['queued', 'running', 'cancelled'].includes(key) ? '' : 'bad'}">${esc(states[key] ?? key)}</strong>`;
export const verdict = (j) => status(j.failure || j.state);
const active = (j) => ['running', 'queued'].includes(j.state);

function summary(j) {
  return `<div class="actions"><b>${esc(stages[j.stage])}</b><code>${short(j.id)}</code>${verdict(j)}
    <span>已处理 ${j.completed}/${j.total}</span>
    ${j.scores ? `<b>得分 ${fmt(j.scores.score)}</b> · 中位 ${fmt(j.scores.ms)} ms` : ''}</div>
    <progress max="${j.total}" value="${j.completed}" aria-label="已处理测试点"></progress>
    ${j.state === 'failed' && j.completed < j.total ? '<p class="dim">评测已提前结束，进度包含失败点。</p>' : ''}`;
}

function point(d, c) {
  const wrong = d.status === 'wrong' && d.diagnostic?.startsWith('actual: ');
  const actual = wrong ? d.diagnostic.slice(8) : '';
  return `<details ${d.status === 'ok' ? '' : 'open'}><summary>测试点 #${d.index + 1}　${status(d.status)}　${d.status === 'ok' ? `${fmt(d.ms)} ms · ${fmt(d.memory)} KiB` : ''}</summary>
    ${c ? `输入<pre>${esc(c.input)}</pre>` : ''}
    ${
      wrong
        ? `<div class="split"><div>预期输出<pre>${esc(c?.expected ?? '见题面')}</pre></div>
      <div>实际输出${actual.length >= 2000 ? '（可能截断）' : ''}<pre>${esc(actual)}</pre></div></div>`
        : d.diagnostic
          ? `<pre>${esc(d.diagnostic)}</pre>`
          : `<p>得分 ${fmt(d.score)} · CPU ${fmt(d.cpu)} ms</p>`
    }</details>`;
}

// One read at a time; never replay a submission when a status request fails.
export function watch(root, job, onFinish) {
  let timer,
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
      const j = await api('job', { id: job.id, offset });
      if (!live()) return;
      if (active(j)) {
        root.innerHTML = summary(j);
        timer = setTimeout(read, 2000);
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
        (j.stage === 'dev'
          ? [...rows]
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
      for (const btn of root.querySelectorAll('button'))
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
      root.innerHTML =
        summary(job) +
        `<p role="alert">报告读取失败：${esc(e.message)}</p><button type="button">重新读取结果</button>`;
      root.querySelector('button').onclick = () => {
        root.querySelector('button').disabled = true;
        read();
      };
    }
  }
  read();
}
