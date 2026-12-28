import { $, api, json, opts, short } from './ui.js';
import { languages } from './problem.js';
import { changes } from './changes.js';
import { verdictText } from './report.js';

// Page-local only: never put private code in persistent browser storage.
const buffers = new Map();
export const clearBuffers = () => buffers.clear();

export function editor(p, a, ctx, initial) {
  const key = JSON.stringify([ctx.user.id, ctx.project, a.id]);
  const session = buffers.get(key) ?? { language: p.languages[0], drafts: new Map() };
  buffers.set(key, session);
  const select = $('#language'),
    input = $('#code'),
    mode = $('#source-mode'),
    hint = $('#saved'),
    file = $('#filename'),
    lines = $('#lines'),
    issue = $('#issue'),
    revisions = $('#revisions'),
    restore = $('#restore'),
    preview = $('#revision-preview'),
    notice = $('#report-source');
  let language,
    advanced,
    filename,
    origin,
    submitted,
    pending,
    lineCount = 0;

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
  function clearPreview() {
    if (preview.hidden) return;
    issue.textContent = '';
    preview.hidden = true;
    $('#revision-diff').textContent = '';
    $('#apply-revision').onclick = null;
  }
  function endRead() {
    if (pending) issue.textContent = '';
    pending = null;
    restore.textContent = revisions.value === jobs[0]?.id ? '载入上次提交' : '载入所选提交';
  }
  function edited() {
    if (pending) endRead();
    clearPreview();
    gutter();
    notice.hidden =
      !submitted ||
      (submitted.language === language && submitted.advanced === advanced && submitted.value === input.value);
  }
  function update() {
    mode.textContent = advanced ? '单文件编辑' : '多文件 JSON';
    file.textContent = advanced ? '源码包 · JSON' : filename;
    input.placeholder = advanced ? '输入完整源码包' : '在此编写 ' + languages[language] + ' 代码';
    $('#editing').textContent = origin ? '修改提交 ' + short(origin) : '';
  }
  function load(lang) {
    language = select.value = session.language = lang;
    const saved = session.drafts.get(lang);
    const entry = { python: 'main.py', cpp: 'main.cpp', rust: 'main.rs' }[lang];
    filename =
      p.sdk?.[lang]?.[entry] !== undefined
        ? { python: 'solution.py', cpp: 'lib.cpp', rust: 'lib.rs' }[lang]
        : entry;
    advanced = saved?.advanced ?? false;
    origin = saved?.origin;
    input.value = saved?.value ?? '';
    hint.textContent = saved ? '已恢复本页草稿' : '本页自动暂存，刷新后清除';
    edited();
    update();
  }
  function value() {
    if (!advanced) return { language, files: { [filename]: input.value }, params: {}, parents: [], note: '' };
    const src = JSON.parse(input.value);
    if (
      src?.language !== language ||
      !src.files ||
      typeof src.files !== 'object' ||
      Array.isArray(src.files) ||
      Object.values(src.files).some((v) => typeof v !== 'string')
    )
      throw Error('请检查源码包的 files 和所选语言');
    return src;
  }
  input.oninput = () => {
    session.drafts.set(language, { advanced, value: input.value, origin });
    hint.textContent = '已暂存于本页，刷新后清除';
    edited();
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
      input.oninput();
      update();
    } catch (e) {
      issue.textContent = e.message;
    }
  };
  select.onchange = () => {
    issue.textContent = '';
    load(select.value);
  };

  function review(job, source) {
    if (job.language !== language) load(job.language);
    const target = { ...source, note: job.note, parents: job.parents };
    const multi =
      Object.keys(source.files).length !== 1 ||
      !Object.hasOwn(source.files, filename) ||
      Object.keys(source.params ?? {}).length > 0 ||
      !!job.parents?.length ||
      !!job.note;
    const text = multi ? json(target) : source.files[filename];
    function apply() {
      advanced = multi;
      origin = job.id;
      input.value = text;
      input.oninput();
      update();
      hint.textContent = '已载入历史源码，暂存于本页';
      input.focus();
    }
    if ((!advanced && !input.value) || (advanced === multi && input.value === text)) return apply();
    $('#revision-title').textContent = `${languages[language]} · ${short(job.id)} 与当前草稿不同`;
    let draft;
    try {
      draft = value();
    } catch {
      // A partially typed JSON package must also survive a restore request.
      draft = null;
    }
    $('#revision-diff').textContent = draft
      ? changes(draft, target)
      : '当前源码包格式不完整，无法对比。替换将丢失本页这份草稿。';
    $('#apply-revision').onclick = apply;
    preview.hidden = false;
    preview.scrollIntoView({ block: 'nearest' });
  }
  $('#keep-draft').onclick = () => {
    clearPreview();
    input.focus();
  };
  const jobs = ctx.w.jobs
    .filter((j) => j.owner === ctx.user.id && j.arena === a.id && j.stage !== 'final')
    .reverse();
  function list(selected) {
    revisions.hidden = restore.hidden = !jobs.length;
    revisions.innerHTML = opts(
      jobs.map((j) => [
        j.id,
        `${j.stage === 'dev' ? '测试' : '正式'} · ${languages[j.language]} · ${verdictText(j)} · ${short(j.id)}`,
      ]),
    );
    if (selected && jobs.some((j) => j.id === selected)) revisions.value = selected;
    endRead();
  }
  revisions.onchange = () => {
    endRead();
    clearPreview();
  };
  restore.onclick = async () => {
    if (pending) return;
    const job = jobs.find((j) => j.id === revisions.value);
    const current = (pending = {});
    const live = () =>
      pending === current && input.isConnected && $('dialog').open && ctx.project === $('#project').value;
    issue.textContent = '';
    clearPreview();
    restore.textContent = '正在读取…';
    let source;
    try {
      source = await api('source', { id: job.id });
    } catch (e) {
      if (live()) {
        endRead();
        issue.textContent = e.message;
      }
      return;
    }
    if (!live()) return;
    endRead();
    review(job, source);
  };
  list(initial?.job.id);
  load(initial?.job.language ?? session.language);
  if (initial) review(initial.job, initial.source);
  return {
    history: jobs,
    restoreVersion(id) {
      if (restore.disabled || !jobs.some((j) => j.id === id)) return;
      revisions.value = id;
      revisions.onchange();
      restore.click();
    },
    prepare() {
      if (pending) throw Error('正在读取历史提交，请稍后再提交或继续编辑');
      if (!preview.hidden) throw Error('请先选择保留草稿或载入历史提交');
      const src = value();
      if (!Object.values(src.files).some((s) => s.trim())) throw Error('请先填写代码');
      submitted = { language, advanced, value: input.value };
      notice.textContent = `编辑内容或模式已变更。以下评测对应提交时的 ${languages[language]} 版本。`;
      notice.hidden = true;
      return src;
    },
    accepted(job) {
      jobs.unshift(job);
      list();
    },
    updateStatus(job) {
      if (verdictText(jobs[0]) === verdictText(job)) return;
      const { state, failure, progress, scores, finished } = job;
      jobs[0] = { ...jobs[0], state, failure, progress, scores, finished };
      list();
    },
    rejected() {
      submitted = null;
      notice.hidden = true;
    },
  };
}
