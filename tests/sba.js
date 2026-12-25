// Consumer contract test: use the sibling SDK, never contact a provider or issue a permit.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { adapters } from '../.sba/worker.mjs';
const { executeApplication } = await import(
  pathToFileURL(resolve(process.argv[2] || '../SpringBok/sdk/application.mjs')).href
);
const manifest = JSON.parse(readFileSync('.sba/manifest.json', 'utf8'));
const sourceSha = '1'.repeat(40);
const request = {
  schemaVersion: 3,
  action: 'verify',
  taskId: 'dc-' + '0'.repeat(32),
  repository: 'example/forge',
  applicationVersion: manifest.version,
  applicationId: manifest.id,
  environment: 'demo',
  sourceSha,
  previous: { sourceSha, applicationVersion: manifest.version },
  configuration: {
    accountId: '0'.repeat(32),
    server: { name: 'forge-demo', url: 'https://forge-demo.example.workers.dev' },
    database: { name: 'test-db', id: '00000000-0000-4000-8000-000000000000' },
    bucket: { id: 'test-bucket' },
  },
};
const invoke = () => executeApplication({ manifest, request, environment: {}, adapter: adapters() });
let calls = 0;
let revision = sourceSha;
globalThis.fetch = async (url, opts) => {
  assert.equal(url, request.configuration.server.url + '/health');
  assert.equal(opts.redirect, 'error');
  assert(!opts.method && !opts.headers);
  calls++;
  return Response.json({ service: 'forge', schema: 1, revision, ready: true });
};
assert.equal((await invoke()).status, 'succeeded');
revision = '2'.repeat(40);
assert.notEqual((await invoke()).status, 'succeeded');
request.configuration.server.url = 'https://unapproved.example';
assert.notEqual((await invoke()).status, 'succeeded');
assert.equal(calls, 2);
console.log('SpringBok SDK offline verify: revision, mismatch, origin guard passed');
