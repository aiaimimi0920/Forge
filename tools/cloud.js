import { api } from './client.js';
import { setTimeout as wait } from 'node:timers/promises';
import { key } from '../server/schema.js';
export async function execute(vm, call) {
  const { instanceId, operation, action, maxSeconds } = vm;
  const before = await call('');
  if (before.id !== instanceId || before.labels?.['forge-runner'] !== vm.node) throw Error('实例归属不匹配');
  const next = action === 'start' ? 'RUNNING' : 'TERMINATED';
  if (action === 'start') {
    const s = before.scheduling;
    if (
      before.status !== 'TERMINATED' ||
      s?.instanceTerminationAction !== 'STOP' ||
      !(Number(s.maxRunDuration?.seconds) > 0 && Number(s.maxRunDuration.seconds) <= maxSeconds)
    )
      throw Error('未满足定时停止约束');
  } else if (action !== 'stop' || before.status !== 'RUNNING') throw Error('停止状态不明确');
  const receipt = await call('/' + action + '?requestId=' + operation);
  if (receipt.error || receipt.targetId !== instanceId) throw Error('未确认操作');
  for (let i = 0; i < 36; i++) {
    const after = await call('');
    if (after.id !== instanceId) throw Error('实例已变化');
    if (after.status === next) return action === 'start' ? 'running' : 'stopped';
    await wait(5000);
  }
  throw Error('超时');
}
async function step(project) {
  const vm = await api('cloudnext', { project });
  if (!vm) return;
  const base =
    'https://compute.googleapis.com/compute/v1/projects/' +
    vm.projectId +
    '/zones/' +
    vm.zone +
    '/instances/' +
    vm.instance;
  const call = async (suffix) => {
    const res = await fetch(base + suffix, {
      method: suffix ? 'POST' : 'GET',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + process.env.GOOGLE_ACCESS_TOKEN },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw Error('Compute Engine: ' + res.status);
    return res.json();
  };
  let outcome = 'unknown';
  try {
    outcome = await execute(vm, call);
  } finally {
    await api('cloudack', { project, operation: vm.operation, outcome });
  }
}
if (import.meta.main) {
  const project = key.parse(process.argv[2]);
  if (process.env.FORGE_ALLOW_CLOUD !== project || !process.env.GOOGLE_ACCESS_TOKEN)
    throw Error('未授权云调度');
  for (;;) {
    await step(project);
    await wait(30000);
  }
}
