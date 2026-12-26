import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { api } from './client.js';
import { problem, files } from '../server/schema.js';
import { digest } from '../server/db.js';
import { assemble } from './project.js';
import { partition } from '../web/draft.js';
import { verifyCommand, usage } from './verify.js';
const [op, arg, dest] = process.argv.slice(2);
async function main() {
  if (!op || op === 'help') {
    console.log(
      'forge <操作> [输入.json | -] [输出路径]  ·  validate / shard / draft / publish / project / projects / workspace / arena / problem / submit / job / lineage / source / cancel / board / research / tick / final / archive / export / access / naccount / naccountadmin',
    );
    console.log(usage);
    return;
  }
  if (op === 'verify') {
    console.log(verifyCommand(process.argv.slice(3)));
    return;
  }
  if (['pack', 'solution'].includes(op)) {
    if (!arg || !dest) throw Error('请提供工程目录与新的私有输出路径');
    const data = JSON.stringify(assemble(arg, op), null, 2);
    writeFileSync(dest, data, { flag: 'wx', mode: 0o600 });
    return;
  }
  const data = arg ? JSON.parse(readFileSync(arg === '-' ? 0 : arg, 'utf8')) : {};
  if (op === 'validate') {
    problem.parse(data);
    console.log('题目包结构有效');
    return;
  }
  if (['access', 'rotate', 'export', 'tick'].includes(op) && !dest) throw Error('请指定新的私有输出路径');
  if (op === 'access' || op === 'rotate' || op === 'tick') {
    const fd = openSync(dest, 'wx', 0o600);
    try {
      const result = await api(op, data);
      writeFileSync(fd, JSON.stringify(result, null, 2));
    } finally {
      closeSync(fd);
    }
    return;
  }
  if (op === 'draft' && data.problem?.cases && Buffer.byteLength(JSON.stringify(data)) > 7500000) {
    problem.parse(data.problem);
    data.problem = (await partition(api, data)).problem;
  }
  const result = await api(op, data);
  if (op === 'export') {
    const dir = resolve(dest);
    files.parse(result.source.files);
    if ((await digest(JSON.stringify(result.source))) !== result.sha256) throw Error('源码摘要不一致');
    mkdirSync(dir, { mode: 0o700 });
    for (const [name, body] of Object.entries(result.source.files)) {
      const path = join(dir, 'src', name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body, { flag: 'wx' });
    }
    const { source, ...manifest } = result;
    writeFileSync(join(dir, 'forge.json'), JSON.stringify({ ...manifest, params: source.params }, null, 2), {
      flag: 'wx',
    });
    return;
  }
  const text = JSON.stringify(result, null, 2);
  if (dest) writeFileSync(dest, text, { flag: 'wx', mode: 0o600 });
  else console.log(text);
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
