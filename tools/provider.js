import { endpoint } from './client.js';
import { catalog, resolveModel, responses } from './responses.js';
import { estimate } from '../server/meter.js';

// Keep credentials and the selected catalog in this process for this turn only.
export async function provider({ deadline, maxTokens, maxMicros }) {
  const {
    FORGE_PROVIDER: kind = 'research',
    FORGE_RESEARCH_KEY: key,
    FORGE_RESEARCH_URL: origin,
    FORGE_ALLOW_RESEARCH: allow,
    FORGE_RATES: rates,
    FORGE_URL,
    FORGE_KEY,
  } = process.env;
  if (!origin || !key || allow !== 'yes') throw Error('未授权研发调用');
  if (!['research', 'responses'].includes(kind)) throw Error('FORGE_PROVIDER 无效');
  let url;
  try {
    url = endpoint(origin);
  } catch {
    throw Error('FORGE_RESEARCH_URL 需要 HTTPS 或本机 origin');
  }
  if (origin === 'production' || url === endpoint(FORGE_URL) || key === FORGE_KEY || !/^[!-~]+$/.test(key))
    throw Error('请为研发服务单独配置有效地址和密钥');
  function transport(until) {
    return async (path, body) => {
      const remaining = until - Date.now() - 5000;
      if (remaining <= 0) throw Error('研发授权过期');
      const response = await fetch(url + path, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.min(remaining, body ? 600000 : 15000)),
      });
      if (!response.ok) throw Error('研发服务未确认 ' + response.status);
      return response.json();
    };
  }
  if (deadline <= Date.now() + 5000) throw Error('研发授权即将过期');
  if (kind === 'research')
    return {
      kind,
      inspect: () => ({ status: '仅核对本机配置，服务、模型和费率未验证' }),
      generate: (prompt) => transport(prompt.deadline)('/v1/research', prompt),
    };
  let prices;
  try {
    prices = JSON.parse(rates);
  } catch {
    throw Error('FORGE_RATES 需要 JSON 费率表');
  }
  if (!prices || typeof prices !== 'object' || Array.isArray(prices))
    throw Error('FORGE_RATES 需要 JSON 费率表');
  const available = await catalog(transport(deadline));
  function inspect(requested) {
    const { model, cost } = resolveModel(requested, available, prices);
    // A necessary lower bound only; exact input counting still precedes generation.
    const minimum = estimate({ inputTokens: 1, outputTokens: 16, rate: cost });
    if (maxTokens < 17 || minimum > BigInt(maxMicros))
      throw Error('单轮预算不足以容纳最少输入和 16 个输出 Token');
    return { model, rate: cost };
  }
  return {
    kind,
    inspect,
    generate: (prompt) => responses(prompt, transport(prompt.deadline), prices, available),
  };
}
