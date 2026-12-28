import { $, api, esc, modal, opts, short } from './ui.js';
import { timingNote } from './execution.js';
import { languages } from './problem.js';
import { metricTable, verdictText } from './report.js';
import { pairMetrics, sameTrack } from './feedback.js';
import { changedFiles, lineDiff } from './version-diff.js';
import { offerExperiment } from './experiment.js';

const stage = { dev: '开发', official: '正式', final: '终测' };

function showFiles(root, files) {
  if (!files.length) {
    root.textContent = '源码和版本信息一致。';
    return;
  }
  root.innerHTML = `<label>变更文件与版本信息 · ${files.length}
    <select id="diff-file">${opts(files.map((f, i) => [i, f.name]))}</select></label>
    <p id="diff-summary"></p><pre id="file-diff"></pre>
    <div class="actions" id="diff-pages"><button type="button">上一页</button><span></span><button type="button">下一页</button></div>`;
  const select = $('#diff-file'),
    text = $('#file-diff'),
    pages = $('#diff-pages');
  const [prev, next] = pages.querySelectorAll('button');
  select.onchange = () => {
    const { before, after } = files[select.selectedIndex];
    const diff = lineDiff(before, after);
    let page = 0;
    $('#diff-summary').textContent =
      `${diff.coarse ? '变更范围过大，按整段展示。' : ''}− 基准 ${diff.removed} 行　+ 候选 ${diff.added} 行`;
    function render() {
      text.textContent = diff.page(page);
      text.scrollTop = 0;
      pages.hidden = diff.pages <= 1;
      prev.disabled = page === 0;
      next.disabled = page + 1 >= diff.pages;
      pages.querySelector('span').textContent = `${page + 1} / ${diff.pages}`;
    }
    prev.onclick = () => {
      page--;
      render();
    };
    next.onclick = () => {
      page++;
      render();
    };
    render();
  };
  select.onchange();
}

export function openComparison({ w, project, user }) {
  const jobs = [...w.jobs].reverse();
  const arenas = new Map(w.arenas.map((a) => [a.id, a.title]));
  const choices = opts(
    jobs.map((j) => [
      j.id,
      `${short(j.id)} · ${stage[j.stage]} · ${languages[j.language]} · ${verdictText(j)} · ${j.name} · ${arenas.get(j.arena)}`,
    ]),
  );
  modal(
    '版本对比',
    `<div class="comparison">
    <label>基准版本<select id="compare-base">${choices}</select></label>
    <label>候选版本<select id="compare-candidate">${choices}</select></label>
    <div class="actions"><button type="button" id="swap">交换版本</button><button type="button" id="compare-run" class="primary">比较</button></div>
    <div id="pair-scores"></div><div id="pair-experiment"></div><div id="pair-files"></div></div>`,
  );
  const base = $('#compare-base'),
    candidate = $('#compare-candidate'),
    run = $('#compare-run');
  const scores = $('#pair-scores'),
    experiment = $('#pair-experiment'),
    files = $('#pair-files'),
    issue = $('#issue');
  let revision = 0;
  const reset = () => {
    revision++;
    scores.replaceChildren();
    experiment.replaceChildren();
    files.replaceChildren();
    run.disabled = base.value === candidate.value;
    issue.textContent = run.disabled ? '请选择两个不同的提交。' : '';
  };
  base.onchange = candidate.onchange = reset;
  $('#swap').onclick = () => {
    [base.value, candidate.value] = [candidate.value, base.value];
    reset();
  };
  const previous = jobs.findIndex((j, i) => i && j.state === 'done' && sameTrack(j, jobs[0]));
  base.selectedIndex = previous > 0 ? previous : 1;
  reset();
  run.onclick = async () => {
    const a = jobs[base.selectedIndex],
      b = jobs[candidate.selectedIndex];
    const rows = pairMetrics(a, b, w.versions.find((v) => v.id === b.version)?.objectives);
    const ticket = ++revision;
    const live = () =>
      ticket === revision && run.isConnected && $('dialog').open && $('#project').value === project;
    run.disabled = true;
    experiment.replaceChildren();
    if (rows.length) {
      if (user.role === 'admin' && a.stage === 'official')
        offerExperiment(experiment, { base: a.id, candidate: b.id }, live);
      const render = (note, neutralTiming = true) => {
        scores.innerHTML =
          metricTable(rows, { pair: true, neutralTiming }) +
          `<p class="dim">差值为候选减去基准。↑ 越高越好，↓ 越低越好。</p><p id="pair-timing">${esc(note)}</p>`;
      };
      render('正在核对计时条件…');
      api('timing', { base: a.id, candidate: b.id })
        .then((info) => {
          if (live())
            render(
              timingNote(info, a, b),
              info.placement !== 'same' ||
                info.repeat < 3 ||
                !Number.isFinite(info.jitter.base) ||
                !Number.isFinite(info.jitter.candidate),
            );
        })
        .catch((e) => {
          if (!live()) return;
          render(`无法核对计时条件：${e.message}。请勿据此判断提速，可重新比较。`);
          run.disabled = false;
        });
    } else {
      scores.innerHTML =
        '<p class="dim">仅比较源码。指标对比要求同场、同题目版本、同语言、同阶段，且均已通过开发或正式评测。</p>';
    }
    files.textContent = '正在读取两个版本的源码…';
    try {
      const [left, right] = await Promise.all(
        [a, b].map(async (j) => ({
          ...(await api('source', { id: j.id })),
          note: j.note,
          parents: j.parents,
        })),
      );
      if (live()) showFiles(files, changedFiles(left, right));
    } catch (e) {
      if (live()) {
        files.textContent = `源码读取失败：${e.message}`;
        run.disabled = false;
      }
    }
  };
}
