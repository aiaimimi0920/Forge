import { $, api, esc, json, modal, opts, short } from './ui.js';
import { caseView, description, languages, raw } from './problem.js';
import { watch } from './report.js';

const open = (a) => !a.frozen && a.start <= Date.now() && (!a.end || Date.now() < a.end);
export const canRetry = (w, j) => j.stage !== 'final' && w.arenas.some((a) => a.id === j.arena && open(a));
// Deliberately page-local: no private code in persistent storage on a shared device.
const buffers = new Map();
export const clearBuffers = () => buffers.clear();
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

function editor(p, a, ctx, initial) {
  const select = $('#language'),
    input = $('#code'),
    mode = $('#source-mode'),
    hint = $('#saved'),
    file = $('#filename');
  const lines = $('#lines');
  let lineCount = 0;
  function gutter() {
    const count = input.value.split('\n').length;
    if (count !== lineCount) {
      lines.textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
      lineCount = count;
    }
    lines.scrollTop = input.scrollTop;
  }
  input.onscroll = () => (lines.scrollTop = input.scrollTop);
  input.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const line = input.value.slice(0, input.selectionStart).split('\n').at(-1);
    const extra = language === 'python' && !advanced ? /:\s*$/ : /[{[]\s*$/;
    const indent = line.match(/^[ \t]*/)[0] + (extra.test(line) ? '    ' : '');
    if (!indent) return;
    e.preventDefault();
    input.setRangeText('\n' + indent, input.selectionStart, input.selectionEnd, 'end');
    input.oninput();
  };
  const issue = $('#issue');
  let language, advanced, filename, key;
  function load(lang, source) {
    language = select.value = lang;
    key = [ctx.user.id, ctx.project, a.id, lang].join(':');
    const saved = buffers.get(key);
    const entry = { python: 'main.py', cpp: 'main.cpp', rust: 'main.rs' }[lang];
    filename =
      p.sdk?.[lang]?.[entry] !== undefined
        ? { python: 'solution.py', cpp: 'lib.cpp', rust: 'lib.rs' }[lang]
        : entry;
    if (source) {
      const names = Object.keys(source.files);
      advanced =
        names.length !== 1 ||
        names[0] !== filename ||
        Object.keys(source.params ?? {}).length > 0 ||
        !!source.parents?.length ||
        !!source.note;
      input.value = advanced ? json(source) : source.files[filename];
      hint.textContent = '已载入历史源码，修改后暂存';
    } else {
      advanced = saved?.advanced ?? false;
      input.value = saved?.value ?? '';
      hint.textContent = saved ? '已恢复本页草稿' : '本页自动暂存，刷新后清除';
    }
    update();
  }
  function update() {
    gutter();
    mode.textContent = advanced ? '单文件编辑' : '多文件 JSON';
    file.textContent = advanced ? '源码包 · JSON' : filename;
    input.placeholder = advanced ? '输入完整源码包' : '在此编写 ' + languages[language] + ' 代码';
  }
  function value() {
    if (!advanced) return { language, files: { [filename]: input.value }, params: {}, parents: [], note: '' };
    const src = JSON.parse(input.value);
    if (src?.language !== language || !src.files || typeof src.files !== 'object' || Array.isArray(src.files))
      throw Error('请检查源码包的 files 和所选语言');
    return src;
  }
  input.oninput = () => {
    gutter();
    buffers.set(key, { advanced, value: input.value });
    hint.textContent = '已暂存于本页，刷新后清除';
  };
  mode.onclick = () => {
    issue.textContent = '';
    try {
      const src = value();
      if (
        advanced &&
        (Object.keys(src.files).length !== 1 ||
          typeof src.files[filename] !== 'string' ||
          Object.keys(src.params ?? {}).length ||
          src.parents?.length ||
          src.note ||
          Object.keys(src).some((k) => !['language', 'files', 'params', 'parents', 'note'].includes(k)))
      )
        throw Error('源码包包含其他文件、参数或版本信息，请继续使用多文件 JSON，避免丢失内容。');
      input.value = advanced ? src.files[filename] : json(src);
      advanced = !advanced;
      update();
      input.oninput();
    } catch (e) {
      issue.textContent = e.message;
    }
  };
  select.onchange = () => {
    issue.textContent = '';
    load(select.value);
  };
  load(initial?.language ?? p.languages[0], initial);
  return value;
}

function bindSubmission(ctx, p, a, initial) {
  const getSource = editor(p, a, ctx, initial);
  const run = $('#run'),
    send = $('#send'),
    issue = $('#issue'),
    result = $('#result'),
    dialog = $('dialog');
  const restore = $('#restore');
  const controls = [run, send, $('#match'), $('#language'), $('#source-mode'), restore].filter(Boolean);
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
    let job;
    try {
      const src = getSource();
      if (!Object.values(src.files).some((s) => typeof s === 'string' && s.trim()))
        throw Error('请先填写代码');
      controls.forEach((b) => (b.disabled = true));
      const input = $('#code');
      input.oninput();
      result.textContent = '正在提交…';
      job = await api('submit', { ...src, arena: a.id, stage });
    } catch (e) {
      if (!result.isConnected) return;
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
    if (restore) restore.hidden = true;
    quota();
    const refresh = () => ctx.go('lab', a.id);
    dialog.addEventListener('close', refresh, { once: true });
    const target = document.createElement('div');
    result.replaceChildren(target);
    watch(target, job, (j) => {
      dialog.removeEventListener('close', refresh);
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
  const last =
    canEdit &&
    !retry &&
    w.jobs.findLast((j) => j.owner === ctx.user.id && j.arena === a.id && j.stage !== 'final');
  const select =
    participant && matches.length
      ? `<select id="match" aria-label="竞赛场次">${opts(matches.map((row) => [row.id, row.title + (open(row) ? '' : ' · 不开放')]))}</select>`
      : '';
  modal(
    canEdit ? '做题工作台' : '题面与开发集',
    `<div class="actions match">${select}${last ? button('restore', '载入上次提交') : ''}
    ${retry && canEdit ? `<small>修改提交 ${short(id)}</small>` : ''}</div>` +
      (canEdit
        ? `<div class="workbench">${problemPane(p, version)}
      <section class="coding"><div class="bar"><div class="actions"><select aria-label="编程语言" id="language">${opts(p.languages.map((l) => [l, languages[l]]))}</select>
      <code id="filename"></code></div>${button('source-mode', '多文件 JSON')}</div>
      <div class="editor"><div id="lines" aria-hidden="true"></div><textarea id="code" aria-label="算法源码" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off"></textarea></div>
      <small id="saved"></small><div class="actions submit-line">${button('run', '运行测试')}<button type="button" class="primary" id="send">正式提交</button></div>
      <small id="quota"></small><div id="result" class="report" aria-live="polite"><p class="dim">${p.total ? '运行测试仅检查样例和开发集，不参与排名。' : '此题没有样例或开发集，仅可正式提交。'}</p></div></section></div>`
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
  if (last)
    $('#restore').onclick = async () => {
      try {
        await openWorkbench(ctx, 'retry', last.id);
      } catch (e) {
        $('#issue').textContent = e.message;
      }
    };
  bindSubmission(ctx, p, a, source && { ...source, note: retry.note, parents: retry.parents });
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
  watch($('#history'), job, () => {
    if (['queued', 'running'].includes(job.state)) ctx.go('lab', job.arena);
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
