import { setTimeout as wait } from 'node:timers/promises';
import { api } from './client.js';
import { key } from '../server/schema.js';
import { provider } from './provider.js';
import { supervise } from './director-session.js';
// A separately authorized research gateway enforces per-call cost and token ceilings.
export async function drive(id, invoke = api, generate) {
  let ready;
  if (!generate) {
    const plan = await invoke('tick', { id, prepare: true });
    if (plan.state !== 'prepare') return plan;
    const local = await provider(plan);
    local.inspect(plan.model);
    ready = { rev: plan.rev, model: plan.model };
    generate = local.generate;
  }
  const turn = await invoke('tick', { id, ...(ready && { ready }) });
  if (turn.state !== 'generate') return turn;
  const { token, state, meterVersion, ...prompt } = turn;
  const reply = await generate(prompt);
  const { files, note, parents, tokens, micros, meter } = reply;
  // Older Workers reject unknown proposal fields. Never retry a charged call.
  return invoke('proposal', {
    id,
    token,
    files,
    note,
    parents,
    tokens,
    micros,
    ...(meterVersion === 1 && meter !== undefined && { meter }),
  });
}
export async function check(id, invoke = api) {
  const report = await invoke('researchcheck', { id });
  if (report.strategy !== 'agent' || report.issues.length) return report;
  const local = await provider({
    deadline: report.deadline,
    maxTokens: report.callTokens,
    maxMicros: report.callMicros,
  });
  report.provider = local.kind;
  for (const [i, slot] of report.slots.entries()) {
    if (!slot.active || !slot.remaining) continue;
    try {
      slot.selection = local.inspect(slot.model);
    } catch (e) {
      report.issues.push(`第 ${i + 1} 位：${e.message}`);
    }
  }
  return report;
}
async function main() {
  if (process.argv.length !== 3 && !(process.argv.length === 4 && process.argv[3] === '--check'))
    throw Error('用法：node tools/director.js <任务 UUID> [--check]');
  const id = key.parse(process.argv[2]);
  if (process.argv[3] === '--check') {
    const report = await check(id);
    console.log(JSON.stringify(report, null, 2));
    if (report.issues?.length) process.exitCode = 1;
    return;
  }
  await supervise(id, api, async (invoke) => {
    for (;;) {
      const turn = await drive(id, invoke);
      console.log(turn.reason ? turn.state + ': ' + turn.reason : turn.state || 'submitted');
      if (turn.reason === 'unknown') {
        console.error('生成回执未确认，预留额度未退回；先核对实际用量，不要重放。');
        process.exitCode = 2;
      }
      if (turn.state === 'done') break;
      await wait(5000);
    }
  });
}
if (import.meta.main)
  main().catch((e) => {
    console.error(e instanceof SyntaxError ? '服务返回的 JSON 无效' : e.message);
    process.exitCode = 1;
  });
