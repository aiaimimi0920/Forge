import { api, esc, fmt, opts, short, table } from './ui.js';
import { dispatch, verdictText } from './report.js';

const status = {
  queued: '排队中',
  running: '复测中',
  done: '已完成',
  failed: '复测失败',
  cancelled: '已取消',
};
const active = (r) => ['queued', 'running'].includes(r.state);
export const caution = {
  identical: '代码与参数相同，差异仅作波动参考',
  retry: '发生重试，请在节点稳定后重新测试',
  invalid: '存在无效计时',
  overlap: '候选未稳定领先，或两组耗时范围重叠',
  small: '中位耗时降幅不足 5%',
};

function report({ pairs, base, candidate, peak, wins, reduction, reason, recommendFinal, hasFinal }) {
  const verdict =
    reason !== 'faster'
      ? `暂不能确认提速：${caution[reason]}。`
      : recommendFinal
        ? '候选稳定更快且峰值内存未增加，建议另做独立终测。'
        : '候选稳定更快。' +
          (peak[1] > peak[0] ? '峰值内存增加，请评估取舍。' : '') +
          (!hasFinal ? '当前题目版本缺少终测集或泛化集，无法独立终测。' : '');
  const change =
    reduction == null
      ? '耗时变化未知'
      : `候选中位耗时${reduction < 0 ? '增加' : '减少'} ${fmt(Math.abs(reduction))}%`;
  return (
    `<p><strong>${esc(verdict)}</strong></p>
    <p>${change} · 候选更快 ${wins}/${pairs.length} 轮</p>` +
    table(
      ['指标', '基准 A', '候选 B'],
      [
        ['中位耗时 (ms)', fmt(base.median), fmt(candidate.median)],
        ['范围 (ms)', ...[base, candidate].map((s) => `${fmt(s.min)}–${fmt(s.max)}`)],
        ['峰值内存 (KiB)', ...peak.map(fmt)],
      ],
    ) +
    `<details><summary>每轮加权耗时与判定规则</summary>${table(
      ['轮次 · 顺序', 'A (ms)', 'B (ms)'],
      pairs.map((pair, i) => [`${i + 1} · ${i % 2 ? 'BA' : 'AB'}`, ...pair.map(fmt)]),
    )}
      <p class="dim">只在代码或参数不同、计时有效、无重试、四轮均更快、两组范围不重叠且中位耗时降幅至少 5% 时提示提速。仅供筛选，不是统计证明。</p></details>`
  );
}

export function record(r) {
  const heading = `${esc(r.nodeName)} · ${esc(short(r.id))} · ${status[r.state]} ${r.completed}/${r.total}`;
  const detail = r.summary
    ? report(r.summary)
    : r.failure
      ? `<p>${esc(r.failure === 'score' ? '得分异常' : verdictText(r))}，未生成提速结论。</p>`
      : '';
  return `<p>${heading}</p>${detail}`;
}

export function offerExperiment(root, pair, live) {
  root.innerHTML = '<button type="button" id="ab-open">固定节点复测与记录</button>';
  let revision = 0;
  async function request(op = 'experiments', data = pair) {
    const ticket = ++revision;
    const current = () => live() && ticket === revision;
    if (op !== 'experiment') root.innerHTML = '<p>正在更新复测记录…</p>';
    try {
      const result = await api(op, data);
      if (!current()) return;
      if (op === 'experiments') {
        const { history, nodes, total } = result;
        const pending = history.find(active);
        if (pending) return watch(pending);
        root.innerHTML =
          `<p>按正式测试点逐点交替运行 AB、BA、AB、BA，每轮每份答案每点一次，共 ${total} 次，不计重试。不占提交次数，不改榜单。节点或环境不可用时等待，不换机。</p>` +
          (nodes.length
            ? `<label>本地节点<select id="ab-node">${opts(nodes.map((n) => [n.id, `${n.name} · ${n.busy ? '执行中' : '空闲'}`]))}</select></label>`
            : '<p>暂无匹配的在线本地节点。</p>') +
          `<div class="actions">${nodes.length ? '<button type="button" id="ab-start">开始四轮复测</button>' : ''}<button type="button" id="ab-refresh">刷新</button></div>` +
          history
            .map(
              (r, i) =>
                `<details ${i === 0 ? 'open' : ''}><summary>${esc(new Date(r.created).toLocaleString())} · ${status[r.state]}</summary>${record(r)}</details>`,
            )
            .join('');
        if (nodes.length)
          root.querySelector('#ab-start').onclick = () =>
            request('startexperiment', { ...pair, node: root.querySelector('#ab-node').value });
      } else if (active(result)) return watch(result);
      else root.innerHTML = record(result) + '<button type="button" id="ab-refresh">返回复测记录</button>';
    } catch (error) {
      if (!current()) return;
      root.innerHTML = `<p role="alert">${esc(error.message)}</p><button type="button" id="ab-refresh">重新读取记录</button>`;
    }
    root.querySelector('#ab-refresh').onclick = () => request();

    function watch(r) {
      const id = r.id;
      if (!root.querySelector('#ab-cancel')) {
        root.innerHTML =
          '<div id="ab-progress"></div><p class="dim">只在原节点和环境执行。关闭窗口不停止复测，可按原顺序选择这两个版本查看。</p><button type="button" id="ab-cancel">取消复测</button>';
        root.querySelector('#ab-cancel').onclick = () => request('cancelexperiment', { id });
      }
      root.querySelector('#ab-progress').innerHTML = record(r) + dispatch(r.progress);
      setTimeout(() => {
        if (current()) request('experiment', { id });
      }, 2000);
    }
  }
  root.querySelector('#ab-open').onclick = () => request();
}
