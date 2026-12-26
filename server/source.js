import { ensure } from './db.js';
import { key, submission } from './schema.js';
import { coverage, tiers } from '../web/coverage.js';

export const solution = submission.extend({ arena: key.optional() });

export function checkVerification(p) {
  ensure(
    p.profile === 'standard' &&
      !p.node &&
      !['dedicated', 'cloud', 'benchmark'].includes(p.policy) &&
      p.type !== 'benchmark',
    '本机验题仅支持允许本地执行、未指定节点的 standard 环境非基准题',
    422,
  );
  ensure(
    p.repeat === 1 && p.steps === 1 && p.timeMs <= 30000,
    '本机验题仅支持单次、非分段、每点时限不超过 30 秒的题目',
    422,
  );
  const { counts, missing } = coverage(p.cases);
  ensure(!missing.length, `验题缺少测试集：${missing.map((t) => tiers[t]).join('、')}`, 422);
  return counts;
}

export function checkSource(p, src) {
  ensure(p.languages?.includes(src.language), '不允许的语言', 422);
  const adapter = Object.keys(p.sdk[src.language] || {}),
    paths = [...Object.keys(src.files), ...adapter];
  ensure(
    new Set(paths.map((f) => f.toLowerCase())).size === paths.length &&
      !paths.some((f) => paths.some((g) => g.toLowerCase().startsWith(f.toLowerCase() + '/'))),
    '源码或适配器路径冲突',
    422,
  );
  ensure(
    paths.includes({ python: 'main.py', cpp: 'main.cpp', rust: 'main.rs' }[src.language]),
    '缺少编译入口或题目适配器',
    422,
  );
}
