import { z } from 'zod';
import { ensure } from './db.js';
import { label } from './schema.js';

// Upper bounds in micro-USD per million tokens, not a provider invoice.
export const rate = z.strictObject({ input: z.int().nonnegative(), output: z.int().positive() });
export const modelName = label.regex(/^[^\p{Cc}]+$/u);
export const meter = z.strictObject({
  model: modelName,
  reportedModel: modelName.optional(),
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().positive(),
  rate,
});

export const million = 1_000_000n;
export function estimate({ inputTokens, outputTokens, rate }) {
  const amount = BigInt(inputTokens) * BigInt(rate.input) + BigInt(outputTokens) * BigInt(rate.output);
  return (amount + million - 1n) / million;
}

// This is part of the same revision-guarded write as the job and quota. Never
// infer a selected model or token split for older or aggregate-only proposals.
export function settle(task, { tokens, micros, meter }) {
  const agent = task.ticket.agent;
  if (meter) {
    const requested = task.agents.find((p) => p.id === agent).model;
    ensure(
      meter.model !== 'auto' && (requested === 'auto' || requested === meter.model),
      '本轮请求模型与配置不符',
      422,
    );
    ensure(
      meter.inputTokens + meter.outputTokens === tokens && estimate(meter) === BigInt(micros),
      '分项用量或费率与提案总计不符',
      422,
    );
  }
  (task.usage ??= []).push({ round: task.jobs.length + 1, agent, tokens, micros, meter });
  task.spentTokens += tokens - task.callTokens;
  task.spentMicros += micros - task.callMicros;
  delete task.ticket;
}

export function abandon(task) {
  if (!task.ticket) return;
  task.reason = 'unknown';
  task.unconfirmedAgent = task.ticket.agent;
  delete task.ticket;
}

// Only used by the administrator's workspace. The ticket itself is private.
export function taskView({ ticket, unconfirmedAgent, ...task }) {
  if (task.strategy === 'agent' && (ticket || task.reason === 'unknown')) {
    task.reservation = {
      agent: ticket?.agent ?? unconfirmedAgent,
      tokens: task.callTokens,
      micros: task.callMicros,
      until: ticket?.until,
    };
  }
  return task;
}
