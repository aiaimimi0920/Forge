import { $, api, modal, opts, short } from './ui.js';
import { caseView, description, languages, raw } from './problem.js';
import { watch } from './report.js';
import { editor } from './editor.js';
export { clearBuffers } from './editor.js';

const open = (a) => !a.frozen && a.start <= Date.now() && (!a.end || Date.now() < a.end);
export const canRetry = (w, j) => j.stage !== 'final' && w.arenas.some((a) => a.id === j.arena && open(a));
const button = (id, text) => `<button type="button" id="${id}">${text}</button>`;

function problemPane(p, version) {
  const { cases, next, total, ...definition } = p;
  return `<section class="reading">${description(p)}
    <h3>可见测试点 · ${total}</h3><div id="examples">${cases.map(caseView).join('')}</div>
    ${next != null ? button('more', '加载更多测试点') : ''}
    ${raw('题目配置与 SDK · ' + short(version), definition)}</section>`;
}

function loadMore(p, version) {
  const more = $('#more'),
    list = $('#examples');
  if (!more) return;
  let offset = p.next;
  more.onclick = async () => {
    more.disabled = true;
    const issue = $('#issue');
    issue.textContent = '';
    try {
      const r = await api('problem', { id: version, offset });
      list.insertAdjacentHTML('beforeend', r.cases.map((c, i) => caseView(c, i + offset)).join(''));
      offset = r.next;
      more.hidden = offset == null;
    } catch (e) {
      if (more.isConnected) issue.textContent = e.message;
    } finally {
      more.disabled = false;
    }
  };
}

function bindSubmission(ctx, p, a, initial) {
  const code = editor(p, a, ctx, initial);
  const run = $('#run'),
    send = $('#send'),
    issue = $('#issue'),
    result = $('#result'),
    dialog = $('dialog');
  const controls = [
    run,
    send,
    $('#match'),
    $('#language'),
    $('#source-mode'),
    $('#revisions'),
    $('#restore'),
  ];
  const count = $('#quota');
  const quota = () => (count.textContent = `已用 ${a.submissions}/${a.limit} 次 · 测试和正式提交均计次`);
  const enable = () => {
    controls.forEach((b) => (b.disabled = false));
    send.disabled = !open(a) || a.submissions >= a.limit;
    run.disabled = send.disabled || !p.total;
    quota();
  };
  enable();
  async function submit(stage) {
    issue.textContent = '';
    let job, src;
    try {
      src = code.prepare();
    } catch (e) {
      issue.textContent = e.message;
      return;
    }
    controls.forEach((b) => (b.disabled = true));
    result.textContent = '正在提交…';
    try {
      job = await api('submit', { ...src, arena: a.id, stage });
    } catch (e) {
      if (!result.isConnected) return;
      code.rejected();
      result.replaceChildren();
      issue.textContent = e.message;
      enable();
      return;
    }
    if (!result.isConnected || !dialog.open) {
      if (!dialog.open && ctx.project === $('#project').value) await ctx.go('lab', a.id);
      return;
    }
    a.submissions++;
    code.accepted(job);
    quota();
    const refresh = () => ctx.go('lab', a.id);
    dialog.addEventListener('close', refresh, { once: true });
    const target = document.createElement('div');
    result.replaceChildren(target);
    const finished = (j) => {
      dialog.removeEventListener('close', refresh);
      code.updateStatus(j);
      enable();
      const board = j.stage === 'official' && j.state === 'done';
      ctx.go(board ? 'arena' : 'lab', a.id);
      if (j.state === 'failed') {
        result.insertAdjacentHTML('afterbegin', button('return-code', '返回代码 ↑'));
        $('#return-code').onclick = () => {
          $('#code').focus();
          $('#code').scrollIntoView({ block: 'nearest' });
        };
      }
      if (board) {
        result.insertAdjacentHTML('beforeend', button('ranking', '查看排行榜 →'));
        $('#ranking').onclick = () => dialog.close();
      }
      if (document.activeElement !== $('#code')) result.scrollIntoView({ block: 'nearest' });
    };
    watch(target, job, {
      fresh: true,
      history: code.history,
      objectives: p.objectives,
      onRestore: code.restoreVersion,
      onFinish: finished,
      onProgress: code.updateStatus,
    });
    result.scrollIntoView({ block: 'nearest' });
  }
  run.onclick = () => submit('dev');
  send.onclick = () => submit('official');
}

export async function openWorkbench(ctx, name, id) {
  const previous = $('form').onsubmit,
    inside = $('dialog').open;
  const { w, participant } = ctx;
  const retry = name === 'retry' ? w.jobs.find((j) => j.id === id) : null;
  const matches = w.arenas.filter((a) => name !== 'problem' || a.version === id);
  const selected = retry?.arena || (name === 'submit' && id) || ctx.arena;
  const a =
    matches.find((a) => a.id === selected && (open(a) || retry || (name === 'submit' && id))) ||
    matches.findLast(open) ||
    matches.at(-1);
  const version = name === 'problem' ? id : a.version;
  const canEdit = participant && a && open(a);
  const [p, source] = await Promise.all([
    api('problem', { id: version }),
    retry && canEdit ? api('source', { id }) : null,
  ]);
  if (
    ctx.project !== $('#project').value ||
    document.body.hidden ||
    previous !== $('form').onsubmit ||
    inside !== $('dialog').open
  )
    return;
  const select =
    participant && matches.length
      ? `<select id="match" aria-label="竞赛场次">${opts(matches.map((row) => [row.id, row.title + (open(row) ? '' : ' · 不开放')]))}</select>`
      : '';
  modal(
    canEdit ? '做题工作台' : '题面与开发集',
    `<div class="actions match">${select}${canEdit ? `<select id="revisions" aria-label="本场我的提交"></select>${button('restore', '载入上次提交')}<small id="editing"></small>` : ''}</div>` +
      (canEdit
        ? `<div class="workbench">${problemPane(p, version)}
      <section class="coding"><div class="bar"><div class="actions"><select aria-label="编程语言" id="language">${opts(p.languages.map((l) => [l, languages[l]]))}</select>
      <code id="filename"></code></div>${button('source-mode', '多文件 JSON')}</div>
      <div id="revision-preview" hidden><b id="revision-title"></b>
      <small>变更范围摘要：− 当前草稿　+ 历史提交</small><pre id="revision-diff"></pre>
      <div class="actions">${button('keep-draft', '保留当前草稿')}${button('apply-revision', '替换当前草稿')}</div></div>
      <div class="editor"><div id="lines" aria-hidden="true"></div><textarea id="code" aria-label="算法源码" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off"></textarea></div>
      <small id="saved"></small><div class="actions submit-line">${button('run', '运行测试')}<button type="button" class="primary" id="send">正式提交</button></div>
      <small id="quota"></small><p id="report-source" role="status" hidden></p>
      <div id="result" class="report" aria-live="polite"><p class="dim">${p.total ? '运行测试仅检查样例和开发集，不参与排名。' : '此题没有样例或开发集，仅可正式提交。'}</p></div></section></div>`
        : (participant ? '<p class="dim">当前没有开放的竞赛，暂不可提交。</p>' : '') +
          problemPane(p, version)),
  );
  loadMore(p, version);
  const match = $('#match');
  if (match) {
    match.value = a.id;
    match.onchange = async () => {
      const next = match.value;
      match.value = a.id;
      try {
        await openWorkbench(ctx, 'submit', next);
      } catch (e) {
        $('#issue').textContent = e.message;
      }
    };
  }
  if (!canEdit) return;
  bindSubmission(ctx, p, a, source && { source, job: retry });
}

function historyDialog(ctx, id, title, content) {
  const job = ctx.w.jobs.find((j) => j.id === id);
  const retry = ctx.participant && job && canRetry(ctx.w, job);
  modal(title, content, retry ? () => openWorkbench(ctx, 'retry', id) : undefined, '修改重交');
  return job;
}

export function openReport(ctx, id) {
  const job = historyDialog(
    ctx,
    id,
    '评测报告',
    '<div id="history" class="report" aria-live="polite"></div>',
  );
  watch($('#history'), job, {
    history: ctx.w.jobs,
    objectives: ctx.w.versions.find((v) => v.id === job.version)?.objectives,
    onRestore:
      ctx.participant && job.owner === ctx.user.id && canRetry(ctx.w, job)
        ? (best) => openWorkbench(ctx, 'retry', best)
        : undefined,
    onFinish() {
      if (['queued', 'running'].includes(job.state)) ctx.go('lab', job.arena);
    },
  });
}

export async function openSource(ctx, id) {
  const source = await api('source', { id });
  if (ctx.project !== $('#project').value || document.body.hidden) return;
  const files = Object.keys(source.files);
  historyDialog(
    ctx,
    id,
    '算法源码 · ' + short(id),
    `<select id="file-name" aria-label="源文件">${opts(files)}</select><pre id="file-code"></pre>` +
      raw('完整源码包 · JSON', source),
  );
  const select = $('#file-name');
  select.onchange = () => ($('#file-code').textContent = source.files[select.value]);
  select.onchange();
}
