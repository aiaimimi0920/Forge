import { z } from 'zod';
export const key = z.string().uuid(),
  subject = z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\s\p{Cc}]+$/u),
  label = z.string().trim().min(1).max(120),
  lang = z.enum(['python', 'cpp', 'rust']);
export const ident = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/)
  .refine((s) => !(s in Object.prototype) && s !== 'prototype');
export const num = z.number().finite().min(-1e12).max(1e12),
  pos = z.int().positive();
export const kinds = [
  'standard',
  'special',
  'optimization',
  'interactive',
  'online',
  'simulation',
  'benchmark',
  'multi',
];
const file = z
  .string()
  .regex(/^(?:[a-zA-Z0-9_][-a-zA-Z0-9_.]{0,60}[/]){0,6}[a-zA-Z0-9_][-a-zA-Z0-9_.]{0,60}$/)
  .refine(
    (n) =>
      !n.split('/').some((x) => /^(con|nul|prn|aux|com[0-9]|lpt[0-9])([.]|$)/i.test(x) || x.endsWith('.')),
  );
export const files = z
  .record(file, z.string().max(500000))
  .refine(
    (o) =>
      Object.keys(o).length > 0 &&
      Object.keys(o).length <= 100 &&
      new Set(Object.keys(o).map((n) => n.toLowerCase())).size === Object.keys(o).length,
  );
export const params = z.record(ident, num).refine((o) => Object.keys(o).length <= 32);
export const test = z.strictObject({
  tier: z.enum(['sample', 'dev', 'official', 'final', 'general']),
  group: label.default('default'),
  input: z.string().max(1000000),
  expected: z.string().max(1000000).optional(),
  weight: num.positive().default(1),
});
const definition = z.strictObject({
  code: ident,
  title: label,
  statement: z.string().min(1).max(60000),
  type: z.enum(kinds),
  public: z.boolean().default(false),
  languages: z.array(lang).nonempty().optional(),
  interface: z.enum(['stdio', 'function', 'library', 'stateful', 'interactive', 'project']).default('stdio'),
  sdk: z.partialRecord(lang, files).default({}),
  profile: ident.default('standard'),
  dependencies: z.array(label).max(100).default([]),
  checker: z.string().min(1).max(100000).optional(),
  steps: pos.max(128).default(1),
  timeMs: pos.max(3600000).default(3000),
  memoryMB: pos.min(32).max(4096).default(256),
  repeat: pos.max(100).default(1),
  policy: z
    .enum(['any', 'local', 'cloud', 'dedicated', 'preferLocal', 'preferCloud', 'benchmark'])
    .default('any'),
  node: key.optional(),
  objectives: z.record(ident, z.enum(['max', 'min'])).default({ score: 'max', ms: 'min' }),
  feedback: z.enum(['total', 'group']).default('group'),
});
export const indexedProblem = definition.extend({ shards: z.array(key).min(1).max(256) });
export const problem = definition.extend({ cases: z.array(test).min(1).max(256) }).superRefine(checkProblem);
export const manifest = definition
  .extend({
    cases: z
      .array(
        test
          .pick({ tier: true, group: true, weight: true })
          .extend({ ref: z.string().length(64), offset: z.int().nonnegative(), answered: z.boolean() }),
      )
      .min(1)
      .max(256),
  })
  .superRefine(checkProblem);
function checkProblem(p, c) {
  const check = (ok, message) => {
    if (!ok) c.addIssue({ code: 'custom', message });
  };
  check(
    p.cases.some((t) => t.tier === 'official'),
    '缺少正式测试',
  );
  check(
    p.checker ||
      (['standard', 'benchmark'].includes(p.type) &&
        p.cases.every((t) => t.expected !== undefined || t.answered)),
    '需要独立 checker 或标准答案',
  );
  check(
    (!['dedicated', 'benchmark'].includes(p.policy) && p.type !== 'benchmark') || p.node,
    '请指定执行节点',
  );
  check(p.type !== 'benchmark' || p.repeat >= 3, '基准至少重复三次');
  check(
    p.steps === 1 ||
      (p.interface === 'stdio' &&
        p.repeat === 1 &&
        ['standard', 'special', 'optimization', 'multi'].includes(p.type)),
    '分段执行仅支持单次、非交互式 stdio 题目',
  );
  check(!p.dependencies.length || p.profile !== 'standard', '依赖需要预构建环境');
  check(new Set(p.dependencies).size === p.dependencies.length, '依赖声明重复');
  const native = p.dependencies.filter((d) => /^(cpp|rust):/.test(d));
  check(
    native.every((d) => /^(cpp|rust):[a-zA-Z][a-zA-Z0-9_]{0,47}@[a-zA-Z0-9._+-]{1,64}$/.test(d)) &&
      new Set(native.map((d) => d.split('@')[0])).size === native.length,
    '原生库名或版本不合法',
  );
  check(Object.keys(p.objectives).length > 0 && Object.keys(p.objectives).length <= 16, '需要 1–16 个目标');
  check(
    p.checker ||
      Object.keys(p.objectives).every((k) =>
        ['ms', 'memory', 'p95', 'p99', 'score', 'cpu', 'jitter'].includes(k),
      ),
    '自定义目标需要 checker',
  );
}
export const contest = z
  .strictObject({
    version: key,
    title: label,
    mode: z.enum(['challenge', 'contest', 'season']).default('challenge'),
    sharing: z.enum(['private', 'open', 'delayed', 'collab']).default('private'),
    start: z.int().nonnegative().default(0),
    end: pos.optional(),
    limit: pos.max(100000).default(1000),
    rounds: pos.max(52).default(1),
  })
  .refine(
    (x) =>
      (x.mode === 'challenge' || x.end) &&
      (!x.end || x.end > x.start) &&
      (x.sharing !== 'delayed' || x.end) &&
      (x.rounds === 1 ||
        (x.mode === 'season' && x.start > 0 && x.start + (x.end - x.start) * x.rounds <= 8640000000000000)),
  );
export const submission = z.strictObject({
  arena: key,
  language: lang,
  files,
  params: params.default({}),
  parents: z.array(key).max(8).default([]),
  note: z.string().max(2000).default(''),
  stage: z.enum(['dev', 'official']).default('official'),
});
export const identity = z
  .strictObject({
    project: key,
    name: label,
    role: z.enum(['runner', 'agent', 'author', 'member', 'viewer', 'director']),
    subject: subject.optional(),
    location: z.enum(['local', 'cloud']).default('local'),
    trusted: z.boolean().default(false),
    calibrated: z.boolean().default(false),
    languages: z.array(lang).nonempty().default(['python', 'cpp', 'rust']),
    profiles: z.array(ident).default(['standard']),
    memoryMB: pos.max(4096).default(512),
    types: z.array(z.enum(kinds)).default(kinds),
  })
  .refine((v) => !v.subject || ['member', 'viewer', 'author'].includes(v.role));
export const report = z.strictObject({
  status: z.enum(['ok', 'wrong', 'timeout', 'memory', 'output', 'runtime', 'compile', 'infra']),
  score: num.nonnegative(),
  ms: num.nonnegative(),
  memory: num.nonnegative(),
  cpu: num.nonnegative(),
  p95: num.nonnegative(),
  p99: num.nonnegative(),
  metrics: params.default({}),
  diagnostic: z.string().max(4096).default(''),
});
