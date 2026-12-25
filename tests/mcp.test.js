import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
import test from 'node:test';
test('stdio handshake and tools/list never expose administrative write capabilities', async () => {
  const client = new Client({ name: 'forge-tests', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['tools/mcp.js'] }));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    assert(tools.includes('forge_submit') && tools.includes('forge_draft'));
    assert(tools.includes('forge_lineage') && tools.includes('forge_shard'));
    assert(!tools.includes('forge_publish') && !tools.includes('forge_access'));
  } finally {
    await client.close();
  }
});
