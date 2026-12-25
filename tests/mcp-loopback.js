// Only synthetic public fixtures on a private loopback development service.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import { api } from '../tools/client.js';
const origin = 'http://127.0.0.1:8791';
process.env.FORGE_URL = origin;
process.env.FORGE_KEY = readFileSync('.dev.vars', 'utf8').match(/^FORGE_ADMIN_KEY=(.+)$/m)[1];
const project = (
  await api('project', {
    name: '接口验证 · ' + crypto.randomUUID().slice(0, 6),
    language: 'python',
    public: true,
  })
).id;
const clients = [],
  grants = [];
async function grant(role) {
  const identity = await api('access', {
    project,
    name: 'fixture ' + role,
    role,
    trusted: role === 'runner',
  });
  grants.push(identity.id);
  return { FORGE_KEY: identity.token, FORGE_URL: origin };
}
async function connect(env) {
  const client = new Client({ name: 'forge-loopback', version: '1' });
  clients.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['tools/mcp.js'], env }));
  return async (op, args, denied = false) => {
    const result = await client.callTool({ name: 'forge_' + op, arguments: args });
    const text = result.content[0].text;
    if (denied) {
      assert(result.isError && text.startsWith('403:'));
      return;
    }
    assert(!result.isError, op + ' failed');
    return JSON.parse(text);
  };
}
try {
  const author = await connect(await grant('author'));
  const agent = await connect(await grant('agent'));
  const guest = await connect({ FORGE_URL: origin });
  const worker = await grant('runner');
  const cases = ['sample', 'dev', 'official', 'final', 'general'].map((tier, i) => ({
    tier,
    input: String(i),
    expected: String(i * 2),
  }));
  const shard = await author('shard', { project, cases });
  const problem = {
    code: 'TWICE',
    title: '测试翻倍',
    type: 'standard',
    public: true,
    statement: '将输入的整数乘二。',
    shards: [shard.id],
    policy: 'dedicated',
    node: grants.at(-1),
  };
  const draft = await author('draft', { project, problem });
  await agent('draft', { project, problem }, true);
  const version = await api('publish', { id: draft.id, rev: draft.rev });
  const arena = (await api('arena', { version: version.id, title: '合成接口验收' })).id;
  const visible = await guest('problem', { id: version.id });
  assert(!visible.node && !visible.shards && !visible.checker);
  assert.deepEqual(
    visible.cases.map((c) => c.tier),
    ['sample'],
  );
  const workspace = await guest('workspace', { project });
  assert(!workspace.versions[0].requirements && !workspace.people.length && !workspace.drafts.length);
  assert.deepEqual(
    (await agent('problem', { id: version.id })).cases.map((c) => c.tier),
    ['sample', 'dev'],
  );
  const source = { arena, language: 'python', files: { 'main.py': 'print(2*int(input()))' } };
  await guest('submit', source, true);
  const job = await agent('submit', source);
  await promisify(execFile)('python', ['-B', '-m', 'runner', '--once'], {
    env: { ...process.env, ...worker },
    windowsHide: true,
    timeout: 90000,
  });
  const report = await agent('job', { id: job.id });
  assert(report.state === 'done' && !report.details && report.scores.score === 1);
  await guest('source', { id: job.id }, true);
  await author('source', { id: job.id }, true);
  assert.deepEqual((await agent('source', { id: job.id })).files, source.files);
  assert.equal((await guest('board', { id: arena })).rows[0].id, job.id);
  console.log(
    'MCP stdio → local Worker → trusted Docker → board: author, agent, guest and privacy checks passed',
  );
} finally {
  const outcomes = await Promise.allSettled([
    ...clients.map((c) => c.close()),
    ...grants.map((id) => api('revoke', { id })),
  ]);
  assert(
    outcomes.every((r) => r.status === 'fulfilled'),
    'check temporary identities',
  );
}
