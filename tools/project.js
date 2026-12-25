import { readFileSync, realpathSync, lstatSync } from 'node:fs';
import { resolve, join, isAbsolute, relative } from 'node:path';
import { files, problem, submission } from '../server/schema.js';
import { z } from 'zod';
const list = z.array(z.string()).min(1).max(100);
const paths = z.strictObject({
  statement: z.string(),
  cases: z.string(),
  checker: z.string().optional(),
  sdk: z.partialRecord(z.enum(['python', 'cpp', 'rust']), list).default({}),
});
// Read an explicit allowlist, never walk a directory or execute generator code.
export function assemble(directory, kind) {
  const root = realpathSync(resolve(directory));
  let bytes = 0;
  function text(name) {
    files.parse({ [name]: '' });
    let path = root;
    for (const part of name.split('/')) {
      path = join(path, part);
      if (lstatSync(path).isSymbolicLink()) throw Error('拒绝符号链接或 Junction');
    }
    const local = relative(root, realpathSync(path));
    const st = lstatSync(path);
    if (!local || local.startsWith('..') || isAbsolute(local) || !st.isFile() || st.nlink !== 1)
      throw Error('非法项目文件');
    bytes += st.size;
    const max = kind === 'pack' ? 128 : 8;
    if (bytes > max * 1024 * 1024) throw Error('文件总量超过 ' + max + ' MiB');
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  }
  function tree(prefix, names) {
    const entries = names.map((name) => [name, text(prefix + '/' + name)]);
    if (new Set(names).size !== names.length) throw Error('文件名重复');
    return files.parse(Object.fromEntries(entries));
  }
  if (kind === 'solution') {
    const { sources, ...data } = JSON.parse(text('solution.json'));
    return submission.parse({ ...data, files: tree('src', list.parse(sources)) });
  }
  const { assets, ...data } = JSON.parse(text('forge.problem.json'));
  const spec = paths.parse(assets);
  const sdk = Object.fromEntries(
    Object.entries(spec.sdk).map(([lang, names]) => [lang, tree('sdk/' + lang, names)]),
  );
  return problem.parse({
    ...data,
    statement: text(spec.statement),
    cases: JSON.parse(text(spec.cases)),
    sdk,
    checker: spec.checker ? text(spec.checker) : undefined,
  });
}
