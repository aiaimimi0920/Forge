import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { api } from './client.js';
import { key, submission } from '../server/schema.js';
import { page, upload, draftProblem } from '../server/datasets.js';
const server = new McpServer({ name: 'forge', version: '0.1.0-dev.1' });
const item = { id: key };
for (const [name, description, inputSchema] of [
  ['projects', '列出可访问的项目', {}],
  ['workspace', '查看项目题库、比赛、实验和任务', { project: key }],
  ['problem', '下载题面与开发集，next 为下一页 offset', page.shape],
  ['shard', '上传私有测试分片', upload.shape],
  [
    'draft',
    '提交题目草稿供人工审核',
    { project: key, problem: draftProblem, id: key.optional(), rev: z.int().optional() },
  ],
  ['submit', '参加竞赛或提交开发评测', submission.shape],
  ['job', '查看进度与允许的诊断，next 为下一页 offset', page.shape],
  ['lineage', '追溯可见的派生版本', item],
  ['source', '读取获授权的版本源码', item],
  ['cancel', '取消未完成的评测', item],
  ['board', '读取综合、分目标榜及 Pareto 前沿', item],
  ['export', '取回获准交付的算法包', item],
])
  server.registerTool('forge_' + name, { description, inputSchema }, async (input) => {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await api(name, input)) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    }
  });
await server.connect(new StdioServerTransport());
