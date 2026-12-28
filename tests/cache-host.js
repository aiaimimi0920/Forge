import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { candidates } from './candidate-engines.js';

const peers = await candidates(process.argv.slice(2), { cacheTrial: true });
const tasks = [3, 4, 5, 2].map((x, index) => {
  const side = index % 2;
  const source = {
    language: 'cpp',
    files: {
      'main.cpp': `#include <cstdio>\nint main(){int x; if(scanf("%d",&x)==1) printf("%d",${side ? 'x+x' : 'x*x'});}`,
    },
  };
  return {
    job: `fixture-${side}`,
    index: Math.floor(index / 2),
    token: 'fixture',
    problem: { type: 'standard', profile: 'standard', timeMs: 3000, memoryMB: 128 },
    source,
    sourceHash: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
    test: { input: String(x), expected: String(x * x) },
  };
});

async function trial(peer, singleSlot) {
  const { report } = await peer.batch(tasks, singleSlot);
  const { elapsed, status, trace } = report;
  const modes = trace.map((s) => s.mode);
  console.log(JSON.stringify({ name: peer.name, singleSlot, elapsed, status, modes }));
  assert.deepEqual(status, ['ok', 'wrong', 'ok', 'ok']);
  assert(trace.every((s) => s.ready));
  const first = ['build', 'run', 'build', 'run'];
  assert.deepEqual(modes, first.concat(singleSlot ? first : ['run', 'run']));
}

// Reverse the order in the second pair. Each arm starts a fresh runner process.
for (const singleSlot of [true, false, false, true]) {
  const results = await Promise.allSettled(peers.map((p) => trial(p, singleSlot)));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
