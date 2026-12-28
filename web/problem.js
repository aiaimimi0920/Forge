import { esc, json } from './ui.js';

import { tiers } from './coverage.js';
export { tiers };
export const languages = { python: 'Python', cpp: 'C++', rust: 'Rust' };
export const raw = (label, data) =>
  `<details><summary>${esc(label)}</summary><pre>${esc(json(data))}</pre></details>`;

// Only format text. No user HTML, external images or link targets.
export function statement(text) {
  const inline = (s) =>
    esc(s).replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g, (_, code, bold) =>
      code ? `<code>${code}</code>` : `<strong>${bold}</strong>`,
    );
  return text
    .split(/^```[^\n]*$/m)
    .map((block, i) => {
      if (i % 2) return `<pre>${esc(block.replace(/^\n/, ''))}</pre>`;
      return block
        .split('\n')
        .map((line) => {
          const title = line.match(/^#{1,4} (.+)/);
          return title ? `<h3>${inline(title[1])}</h3>` : inline(line);
        })
        .join('\n');
    })
    .join('');
}

export function caseView(c, index) {
  return `<details class="case" ${c.tier === 'sample' && index === 0 ? 'open' : ''}>
    <summary>${esc(tiers[c.tier])} #${index + 1}</summary>
    <div class="split"><div>输入<pre>${esc(c.input)}</pre></div>
    <div>预期输出<pre>${esc(c.expected ?? '由判题器判定')}</pre></div></div></details>`;
}

export function description(p) {
  return `<div class="kicker">${esc(p.code)} / ${esc(p.type)}</div><h2>${esc(p.title)}</h2>
    <p class="dim">${esc(p.timeMs)} ms　·　${esc(p.memoryMB)} MB　·　${p.languages.map((l) => esc(languages[l])).join(' / ')}</p>
    ${p.repeat > 1 ? `<p>${p.node ? '固定节点 · ' : ''}${p.type === 'benchmark' ? '预热 1 次 · ' : ''}每点计时 ${esc(p.repeat)} 次，耗时取中位数。</p>` : ''}
    <div class="statement">${statement(p.statement)}</div>`;
}
