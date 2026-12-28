import { $, api, modal, field, esc, json, opts } from './ui.js';
import { partition } from './draft.js';
import { caseView, description, languages, raw, statement, tiers } from './problem.js';
import { coverageReview } from './coverage.js';

export function review(p, report = '') {
  return `<div class="review">${description(p)}
    <p><b>${p.public ? '允许公开题面与样例' : '仅项目内可见'}</b> · ${p.cases.length} 个测试点 · 发布后此版本不可修改</p>
    ${report}${coverageReview(p.cases, !!report, p)}${p.cases.map(caseView).join('')}${raw('完整定义（含私有数据）', p)}</div>`;
}

export const simple = (p) =>
  p?.type === 'standard' &&
  !p.checker &&
  !p.shards &&
  Array.isArray(p.cases) &&
  p.cases.length <= 256 &&
  p.cases.every(
    (c) => Object.hasOwn(tiers, c?.tier) && typeof c.input === 'string' && typeof c.expected === 'string',
  ) &&
  typeof p.statement === 'string' &&
  (p.languages === undefined ||
    (Array.isArray(p.languages) && p.languages.every((l) => Object.hasOwn(languages, l))));

function addCase(c) {
  const row = document.createElement('div');
  row.className = 'case-row';
  row.innerHTML = `<select aria-label="测试集">${opts(Object.entries(tiers))}</select>
    <textarea aria-label="输入" placeholder="输入" maxlength="1000000" spellcheck="false"></textarea>
    <textarea aria-label="预期输出" placeholder="预期输出" maxlength="1000000" spellcheck="false"></textarea>
    <button type="button" class="danger">移除</button>`;
  const tier = row.querySelector('select'),
    [input, expected] = row.querySelectorAll('textarea');
  tier.value = c.tier;
  input.value = c.input;
  expected.value = c.expected;
  const originalInput = input.value,
    originalExpected = expected.value;
  row.read = () => ({
    ...c,
    tier: tier.value,
    input: input.value === originalInput ? c.input : input.value,
    expected: expected.value === originalExpected ? c.expected : expected.value,
  });
  const remove = row.querySelector('button');
  remove.onclick = () => {
    if (remove.textContent === '确认移除') row.remove();
    else remove.textContent = '确认移除';
  };
  remove.onblur = () => (remove.textContent = '移除');
  $('#case-list').append(row);
  return tier;
}

export async function authorProblem(id, project, mutate, failedRun) {
  const draft = id ? await api('edit', { id }) : null;
  if (failedRun && draft?.report?.id !== failedRun) {
    $('#issue').textContent = '草稿或验题报告已经更新，请重新打开草稿。';
    return;
  }
  let base = draft?.problem ?? {
    code: '',
    title: '',
    statement: '',
    type: 'standard',
    timeMs: 3000,
    memoryMB: 256,
    languages: [project.language],
    cases: ['sample', 'official'].map((tier) => ({ tier, input: '', expected: '' })),
  };
  let advanced = !simple(base);
  modal(
    draft ? '编辑工作草稿' : '新建题目',
    `<div class="author"><div class="bar"><label>导入题目包<input type="file" accept=".json" id="file"></label>
    <button type="button" id="mode"></button></div><div id="definition"></div></div>`,
    async () => {
      const problem = read();
      if (!advanced) {
        if (!problem.languages.length) throw Error('至少选择一种语言');
        if (!problem.cases.some((c) => c.tier === 'official')) throw Error('请添加至少一个正式测试点');
        if (!problem.statement.trim() || !problem.title.trim()) throw Error('请填写标题和题面');
      }
      await mutate(
        'draft',
        await partition(api, { project: project.id, id: draft?.id, rev: draft?.rev, problem }),
      );
    },
    '保存草稿',
  );
  const box = $('#definition'),
    mode = $('#mode'),
    issue = $('#issue');
  const read = () => {
    if (advanced) return JSON.parse($('#definition textarea').value);
    const f = $('form').elements;
    return {
      ...base,
      code: f.code.value,
      title: f.title.value,
      statement: f.statement.value,
      timeMs: f.timeMs.valueAsNumber,
      memoryMB: f.memoryMB.valueAsNumber,
      languages: [...box.querySelectorAll('input:checked')].map((n) => n.value),
      cases: [...box.querySelectorAll('.case-row')].map((row) => row.read()),
    };
  };
  function render() {
    issue.textContent = '';
    mode.textContent = advanced ? '切换到表单' : '高级 JSON';
    if (advanced) {
      box.innerHTML = field('content', '完整题目定义 · JSON（含私有数据）', base, 'json');
      return;
    }
    const choices = base.languages ?? [project.language];
    box.innerHTML = `<div class="limits">
      <label>编号<input name="code" required maxlength="48" pattern="[A-Za-z][A-Za-z0-9_]{0,47}" title="英文字母开头，只含字母、数字和下划线" placeholder="RiseRun" value="${esc(base.code ?? '')}"></label>
      ${field('title', '题目名称', base.title ?? '')}
      <label>时间 / ms<input name="timeMs" type="number" required min="1" max="3600000" value="${esc(base.timeMs ?? 3000)}"></label>
      <label>内存 / MB<input name="memoryMB" type="number" required min="32" max="4096" value="${esc(base.memoryMB ?? 256)}"></label></div>
      <div class="actions">允许语言　${[...new Set([...choices, ...Object.keys(languages)])].map((l) => `<label><input type="checkbox" value="${esc(l)}" ${choices.includes(l) ? 'checked' : ''}> ${esc(languages[l])}</label>`).join('')}
      <small>${base.public ? '允许公开题面与样例' : '项目内可见'} · 标准题</small></div>
      <div class="split preview"><label>题面<textarea name="statement" required maxlength="60000" placeholder="支持 # 标题、**粗体**、行内代码和代码块"></textarea></label>
      <div>实时预览<div class="statement"></div></div></div>
      <div class="bar"><h3>测试数据</h3><button type="button" id="add-case">＋ 添加测试点</button></div>
      <p class="dim">运行测试包含样例和开发集。正式集必填；独立终测需同时提供终测和泛化集。</p>
      <div class="headings"><span>测试集</span><span>输入</span><span>预期输出</span></div><div id="case-list"></div>`;
    const text = box.querySelector('textarea');
    text.value = base.statement;
    text.oninput = () => (box.querySelector('.statement').innerHTML = statement(text.value));
    text.oninput();
    base.cases.forEach(addCase);
    $('#add-case').onclick = () => {
      if ($('#case-list').childElementCount >= 256) {
        issue.textContent = '每版最多 256 个测试点';
        return;
      }
      addCase({ tier: 'dev', input: '', expected: '' }).focus();
    };
  }
  mode.onclick = () => {
    try {
      const next = read();
      if (advanced && !simple(next))
        throw Error('表单仅支持带预期输出的标准题。分片、自定义判题器或其他题型请使用高级 JSON。');
      base = next;
      advanced = !advanced;
      render();
    } catch (e) {
      issue.textContent = e.message;
    }
  };
  $('#file').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!box.isConnected || e.target.files[0] !== file) return;
      base = parsed;
      advanced = !simple(base);
      render();
    } catch (err) {
      issue.textContent = err.message;
    }
  };
  render();
  if (failedRun && !advanced && draft.report.state === 'failed' && draft.report.passed < draft.report.total) {
    const { point, tier } = draft.report;
    const row = box.querySelectorAll('.case-row')[point - 1];
    const label = document.createElement('strong');
    label.className = 'bad';
    label.textContent = `上次验题未通过 · ${tiers[tier]} · 原题包第 ${point} 点`;
    row.prepend(label);
    row.querySelectorAll('textarea')[1].focus();
    row.scrollIntoView({ block: 'center' });
    return;
  }
  box.querySelector('input,textarea')?.focus();
}
