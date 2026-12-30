import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { problem, report } from '../server/schema.js';
import { checkSource, checkVerification, solution } from '../server/source.js';
import { summarize } from '../server/score.js';
import { coverageText, tiers } from '../web/coverage.js';
import { assemble } from './project.js';

export const usage =
  '本机 Docker 验题：verify <工程目录> 或 verify <problem.json> <reference.json> [wrong.json]';

function load(path, maxMiB) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > maxMiB * 1024 * 1024) throw Error('invalid file');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
}

export function verifyCommand(args) {
  if (!args.length || args.length > 3) throw Error(usage);
  const [file, reference, wrong] = args;
  let input;
  try {
    input =
      args.length === 1
        ? [assemble(file, 'pack'), assemble(file, 'solution')]
        : [load(file, 128), load(reference, 8), args.length === 3 ? load(wrong, 8) : undefined];
  } catch {
    throw Error('无法读取验题文件，请检查工程清单、UTF-8 JSON 和大小限制（题包 128 MiB，解法各 8 MiB）');
  }
  return verify(...input);
}

function docker(problem, source) {
  try {
    return JSON.parse(
      execFileSync('python', ['-B', '-X', 'utf8', '-m', 'evaluator.verify'], {
        cwd: resolve(import.meta.dirname, '..'),
        stdio: ['pipe', 'pipe', 'pipe'],
        input: JSON.stringify({ problem, source }),
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      }),
    );
  } catch {
    // Child errors and JSON parser messages may contain private data.
    throw Error('本机判题进程失败，请检查 Python、Docker 本机连接和本地评测镜像');
  }
}

function runBatch(p, source, run) {
  const raw = run(p, source);
  const invalid = Error('验题回执无效或不完整');
  if (!Array.isArray(raw) || !raw.length || raw.length > p.cases.length) throw invalid;
  const results = [];
  for (const item of raw) {
    const parsed = report.safeParse(item);
    if (!parsed.success || (results.length && results.at(-1).status !== 'ok')) throw invalid;
    results.push(parsed.data);
  }
  const status = results.at(-1).status;
  if (status === 'ok') {
    if (results.length !== p.cases.length) throw invalid;
    summarize(p.cases, results, p.objectives);
  }
  return { status, count: results.length };
}

export function verify(input, reference, wrong, run = docker) {
  const parsed = problem.safeParse(input);
  if (!parsed.success) throw Error('题包结构无效，请检查题目定义、正式测试和判题规则');
  const p = parsed.data;
  const counts = checkVerification(p);
  function prepare(raw, name) {
    const result = solution.safeParse(raw);
    if (!result.success) throw Error(`${name}格式无效`);
    const { language, files, params } = result.data;
    p.languages ??= [language];
    checkSource(p, result.data);
    return { language, files, params };
  }
  const good = prepare(reference, '参考解');
  const bad = wrong === undefined ? null : prepare(wrong, '错误解');
  const { status, count } = runBatch(p, good, run);
  if (status !== 'ok')
    throw Error(`参考解未通过：题包第 ${count} 点（${tiers[p.cases[count - 1].tier]}）${status}`);
  const summary = `参考解通过 ${count}/${p.cases.length} · ${coverageText(counts)}`;
  if (!bad) return summary + '\n未提供错误解，未验证区分度';
  const official = p.cases.filter((c) => c.tier === 'official');
  const probe = runBatch({ ...p, cases: official }, bad, run);
  if (probe.status === 'ok') throw Error('错误解通过全部正式测试，请检查用例和判题规则');
  if (probe.status !== 'wrong')
    throw Error(`错误解在正式集第 ${probe.count} 点返回 ${probe.status}，未验证区分度`);
  return summary + `\n正式集第 ${probe.count} 点已将错误解判为 wrong`;
}
