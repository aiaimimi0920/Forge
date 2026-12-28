import assert from 'node:assert/strict';
import test from 'node:test';
import { abandon, settle, taskView } from '../server/meter.js';
import { drive } from '../tools/director.js';
import { usageReport } from '../web/usage.js';

const agent = crypto.randomUUID();
const people = [{ id: agent, name: 'A<name>' }];
const oldTask = () => ({
  strategy: 'agent',
  state: 'active',
  jobs: ['old'],
  limit: 5,
  agents: [{ id: agent, model: 'auto' }],
  tokens: 150,
  micros: 100,
  callTokens: 60,
  callMicros: 40,
  spentTokens: 90,
  spentMicros: 50,
  ticket: { agent, token: 'private', by: 'director', parents: ['private-parent'], until: Date.now() + 60000 },
});
const detail = {
  model: 'chosen',
  inputTokens: 10,
  outputTokens: 15,
  rate: { input: 1_000_000, output: 2_000_000 },
};
const report = (t) => usageReport(taskView(t), new Map(), people);

test('director negotiates details before sending a proposal and never forwards capability flags', async () => {
  for (const meterVersion of [undefined, 1, 2]) {
    const seen = [];
    await drive(
      'task',
      async (op, payload) => {
        seen.push(op);
        if (op === 'tick') return { state: 'generate', token: 'private', meterVersion, language: 'python' };
        assert.equal(Object.hasOwn(payload, 'meter'), meterVersion === 1);
        if (meterVersion === 1) assert.deepEqual(payload.meter, detail);
        assert.equal(payload.tokens, 25);
        assert.equal(payload.micros, 40);
        assert.ok(!('extra' in payload));
      },
      async (prompt) => {
        assert.deepEqual(prompt, { language: 'python' });
        return { tokens: 25, micros: 40, meter: detail, extra: 'drop' };
      },
    );
    assert.deepEqual(seen, ['tick', 'proposal']);
  }
});

test('upgrading mid-task preserves the aggregate and does not attribute earlier charges to later models', () => {
  const t = oldTask();
  const held = report(t);
  assert.match(held.html, /已回报 30 Token · 10 µUSD · 可用 60 Token · 50 µUSD/);
  assert.match(held.html, /预留 60 Token · 40 µUSD/);
  assert.equal(held.rounds.size, 0);
  assert.doesNotMatch(JSON.stringify(taskView(t)), /private|director|ticket/);
  settle(t, { tokens: 25, micros: 40, meter: { ...detail, reportedModel: 'provider<alias>' } });
  t.jobs.push('second');
  const { html, rounds } = report(t);
  assert.match(html, /已回报 55 Token · 50 µUSD · 可用 95 Token · 50 µUSD/);
  assert.match(html, /历史提交没有分项记录/);
  assert.match(
    html,
    /A&lt;name&gt; · auto → chosen（返回 provider&lt;alias&gt;） · 1 次 · 25 Token · 40 µUSD/,
  );
  assert.match(html, /核对模型映射和费率/);
  assert.doesNotMatch(html, /<name>|<alias>|等待提案回执/);
  assert.equal(rounds.has(1), false);
  assert.deepEqual(rounds.get(2), ['auto → chosen<br>返回 provider&lt;alias&gt;', '10 / 15', 25, 40]);
});

test('lost or abandoned receipts remain reserved without assigning fake use to the participant', () => {
  const t = oldTask();
  t.ticket.until = 0;
  assert.match(report(t).html, /用量待核对/);
  abandon(t);
  t.state = 'cancelled';
  assert.equal(t.ticket, undefined);
  assert.match(report(t).html, /已回报 30 Token · 10 µUSD/);
  assert.match(report(t).html, /A&lt;name&gt; · 预留 60 Token · 40 µUSD · 用量待核对/);
  delete t.unconfirmedAgent;
  assert.match(report(t).html, /身份未记录 · 预留 60 Token · 40 µUSD/);
});
