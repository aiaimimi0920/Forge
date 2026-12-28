import { $, api, btn, esc, field, fmt, modal } from './ui.js';
import { languages } from './problem.js';
import { coverageText, tiers } from './coverage.js';
import { verdict } from './report.js';
import { simple } from './author.js';

const active = (v) => ['queued', 'running'].includes(v.state);
const entry = { python: 'main.py', cpp: 'main.cpp', rust: 'main.rs' };
const waiting = {
  unavailable: '没有已授权的受信任本地节点，请联系管理员接入。',
  mismatch: '本地节点不满足当前语言、题型、环境或内存要求，请联系管理员核对配置。',
  paused: '匹配的节点已暂停，请联系管理员恢复调度。',
  offline: '匹配的本地节点离线，请检查节点进程和网络。',
  environment: '在线节点未上报匹配的评测环境，请检查本地镜像和依赖。',
  busy: '匹配的本地节点正在处理其他任务，空闲后会自动领取。',
  ready: '有可用的本地节点，等待领取。',
};

function progress(v) {
  const phase = v.checkingPrefix
    ? '已发现失败，正在核对更早的测试点'
    : v.passed === v.total
      ? `错误解 · 已测试 ${v.tested}/${v.counts.official} 个正式点`
      : '参考解';
  const dispatch = v.inFlight
    ? `${v.inFlight} 个节点执行中`
    : (waiting[v.waiting] ?? '正在确认本地节点状态…');
  const hint = [
    v.retrying && `${esc(v.retrying)} 个测试点正在重评。`,
    v.overdue && `${esc(v.overdue)} 个测试点未按时回报，等待调度器检查重试次数并决定是否重派。`,
    v.infraPending && `${esc(v.infraPending)} 个测试点遇到执行环境异常，等待重派。`,
    v.renewalSeconds && `有测试点待续约，最短剩余 ${esc(v.renewalSeconds)} 秒。无需重新提交。`,
  ]
    .filter(Boolean)
    .join(' ');
  return `<p>${phase} · ${esc(languages[v.currentLanguage])} · ${dispatch}</p>${hint ? `<p class="dim">${hint}</p>` : ''}`;
}

export function draftRow(d, admin) {
  return [
    esc(d.title),
    d.rev,
    d.published ? '有发布记录' : '未发布',
    btn('draft', '编辑', d.id) +
      btn('verifydraft', d.verification ? '验题报告' : '参考解验题', d.id) +
      (admin ? btn('publish', '审核发布', d.id) : '') +
      (admin && d.verification ? btn('timingdraft', '另建计时副本', d.id) : ''),
  ];
}

export function verificationInfo(v) {
  if (!v) return '';
  let note = '';
  if (v.failure === 'accepted') note = '错误解通过全部正式测试，请检查用例和判题规则。';
  else if (v.failure) {
    const where = v.passed === v.total ? '错误解 · 正式集' : `参考解 · ${tiers[v.tier]} · 题包`;
    note = `${where}第 ${v.point} 点：${v.failure === 'metrics' ? '评分指标不完整' : verdict(v)}`;
  } else if (v.state === 'done')
    note = v.probe ? `正式集第 ${v.tested} 点已将错误解判为 wrong` : '未提供错误解，未验证区分度';
  return `<section class="report"><div class="actions"><b>草稿验题</b>${verdict({ state: v.state })}
    <span>参考解通过 ${v.passed}/${v.total}</span></div>
    <progress aria-label="参考解通过点数" max="${v.total}" value="${v.passed}"></progress>
    <p>${active(v) ? '' : esc(languages[v.language]) + ' · '}${coverageText(v.counts)}</p>
    ${active(v) ? progress(v) : ''}
    <p>累计运行 ${fmt(v.durationMs)} ms${v.retries ? ` · 重试 ${v.retries} 次` : ''}${v.score == null ? '' : ` · 参考解正式集得分 ${fmt(v.score)}`}</p>
    ${note ? `<p ${v.failure ? 'role="alert"' : ''}>${note}</p>` : ''}</section>`;
}

function showReport(id, first, refresh, published, canLocate) {
  modal(
    '验题报告',
    `<div id="verification" aria-live="polite"></div>
    <p class="dim">关闭窗口不会取消任务。结果仅适用于本次草稿，不计入比赛成绩。</p>
    <button type="button" id="verify-action" hidden></button>`,
  );
  const root = $('#verification'),
    action = $('#verify-action'),
    dialog = $('dialog');
  const live = () => root.isConnected && dialog.open;
  let timer,
    cancelling = false;
  dialog.addEventListener('close', () => clearTimeout(timer), { once: true });
  async function read() {
    if (!live()) return;
    try {
      const v = await api('verification', { id: first.id });
      if (live() && !cancelling) render(v);
    } catch (e) {
      if (!live() || cancelling) return;
      $('#issue').textContent = e.message;
      action.textContent = '重新读取报告';
      action.disabled = false;
      action.onclick = () => {
        action.disabled = true;
        read();
      };
    }
  }
  function render(v) {
    $('#issue').textContent = '';
    root.innerHTML = verificationInfo(v);
    if (!published && canLocate && v.state === 'failed' && v.passed < v.total)
      root.innerHTML += btn('fixcase', '定位失败用例', `${id}:${v.id}`);
    action.hidden = published;
    action.disabled = false;
    action.textContent = active(v) ? '取消验题' : '重新验题';
    action.onclick = async () => {
      action.disabled = true;
      clearTimeout(timer);
      try {
        if (!active(v)) return await openVerification(id, refresh, true);
        cancelling = true;
        const result = await api('cancelverify', { id: v.id });
        if (live()) render(result);
      } catch (e) {
        cancelling = false;
        if (!live()) return;
        $('#issue').textContent = e.message;
        action.disabled = false;
        if (active(v)) timer = setTimeout(read, 2000);
      }
    };
    if (active(v)) timer = setTimeout(read, 2000);
  }
  render(first);
}

export async function openVerification(id, refresh, restart = false) {
  const d = await api('edit', { id });
  const published = d.hash === d.published;
  const canLocate = simple(d.problem);
  if (d.report && (!restart || active(d.report) || published))
    return showReport(id, d.report, refresh, published, canLocate);
  if (published) return modal('参考解验题', '当前内容已经发布，请编辑并保存新草稿后再验题。');
  if (d.problem.node || d.problem.repeat > 1)
    return modal(
      '参考解验题',
      '固定节点或重复计时的题目不支持草稿验题。请在未固定节点、单次运行的原草稿上验证正确性。',
    );
  const modes = d.problem.languages.map((l) => [l, languages[l] + ' · ' + entry[l]]);
  modes.push(['json', '完整解法 JSON（多文件、SDK 或参数）']);
  modal(
    '参考解验题',
    `<h3>${esc(d.title)} · 修订 ${d.rev}</h3>
    <p class="dim">解法会保存到私有存储。参考解最多由 3 个受信任的本地节点并行测试，错误解按正式集顺序执行。需要五类测试集齐全，不使用云端算力。</p>` +
      field('mode', '输入方式', null, modes) +
      field('reference', '参考解', '', 'code') +
      `<label>已知错误解（可选，同一输入方式）<textarea name="wrong" spellcheck="false" placeholder="仅在正式集运行，必须被判为答案错误"></textarea></label>`,
    async ({ mode, reference, wrong }) => {
      const root = $('[name=reference]');
      function source(value) {
        if (mode !== 'json') return { language: mode, files: { [entry[mode]]: value } };
        try {
          return JSON.parse(value);
        } catch {
          throw Error('请检查解法 JSON 格式');
        }
      }
      if (!reference.trim()) throw Error('请填写参考解');
      const v = await api('verifydraft', {
        id,
        rev: d.rev,
        reference: source(reference),
        wrong: wrong.trim() ? source(wrong) : undefined,
      });
      if (root.isConnected && $('dialog').open) showReport(id, v, refresh, false, canLocate);
      const report = $('#verification');
      try {
        await refresh();
      } catch {
        if (report?.isConnected) $('#issue').textContent = '验题已提交，草稿列表刷新失败，请稍后刷新。';
      }
    },
    '开始验题',
  );
}
