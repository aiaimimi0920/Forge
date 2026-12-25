import { setTimeout as wait } from 'node:timers/promises';
import { api, endpoint } from './client.js';
import { key } from '../server/schema.js';
import { responses } from './responses.js';
// A separately authorized research gateway enforces per-call cost and token ceilings.
export async function drive(id, invoke = api, generate = external) {
  const turn = await invoke('tick', { id });
  if (turn.state !== 'generate') return turn;
  const { token, state, ...prompt } = turn;
  const reply = await generate(prompt);
  const { files, note, parents, tokens, micros } = reply;
  return invoke('proposal', { id, token, files, note, parents, tokens, micros });
}
async function external(prompt) {
  const url = endpoint(process.env.FORGE_RESEARCH_URL);
  if (
    !process.env.FORGE_RESEARCH_KEY ||
    !process.env.FORGE_RESEARCH_URL ||
    process.env.FORGE_ALLOW_RESEARCH !== 'yes'
  )
    throw Error('未授权研发调用');
  const call = async (path, body) => {
    if (Date.now() >= prompt.deadline - 5000) throw Error('研发授权过期');
    const response = await fetch(url + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + process.env.FORGE_RESEARCH_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1, prompt.deadline - Date.now() - 5000)),
    });
    if (!response.ok) throw Error('研发服务未确认 ' + response.status);
    return response.json();
  };
  if (process.env.FORGE_PROVIDER === 'responses')
    return responses(prompt, call, JSON.parse(process.env.FORGE_RATES));
  return call('/v1/research', prompt);
}
if (import.meta.main) {
  const id = key.parse(process.argv[2]);
  for (;;) {
    const turn = await drive(id);
    console.log(turn.reason ? turn.state + ': ' + turn.reason : turn.state || 'submitted');
    if (turn.reason === 'unknown') {
      console.error('生成回执未确认，预留额度未退回；先核对实际用量，不要重放。');
      process.exitCode = 2;
    }
    if (turn.state === 'done') break;
    await wait(5000);
  }
}
