// Anonymous production check. Never automatically follow redirects, log a URL
// with state or present an authorization code to the identity service.
import { pathToFileURL } from 'node:url';

const origin = 'https://forge.aiaimimi.com';
const endpoint = 'https://auth.aiaimimi.com/oauth2/v1/authorize';
const flags = '; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=';

export async function checkLogin(sha, client, request = fetch, inspectApp) {
  let stage = 'arguments';
  function check(ok) {
    if (!ok) throw Error(stage);
  }
  check(typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha));
  const bound = client !== '--unbound';
  check(typeof client === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(client));
  async function call(path, status, init) {
    const response = await request(origin + path, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    check(response.status === status && response.headers.get('cache-control') === 'no-store');
    return response;
  }
  stage = 'deployment';
  const service = await (await call('/health', 200)).json();
  check(
    service.service === 'forge' && service.ready === true && service.schema === 1 && service.revision === sha,
  );
  stage = 'guest';
  const me = await (
    await call('/api/me', 200, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  ).json();
  check(me.role === 'guest' && me.naccount === bound);
  stage = 'login';
  const start = await call('/auth/login', bound ? 302 : 403);
  if (!bound) {
    check(!start.headers.has('location') && !start.headers.has('set-cookie'));
    return;
  }
  const url = new URL(start.headers.get('location'));
  const q = url.searchParams;
  check(url.href.split('?')[0] === endpoint && !url.hash && q.size === 7);
  check(q.get('client_id') === client && q.get('redirect_uri') === origin + '/auth/callback');
  check(q.get('scope') === 'openid profile' && q.get('response_type') === 'code');
  check(q.get('code_challenge_method') === 'S256' && /^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge')));
  const state = q.get('state');
  check(/^[a-f0-9]{64}$/.test(state));
  const cookies = start.headers.getSetCookie();
  const tx = cookies[0]?.split(';')[0];
  check(cookies.length === 1 && /^tx=[a-f0-9]{64}$/.test(tx) && cookies[0] === tx + flags + '300');
  if (inspectApp) await inspectApp(url);
  const path = '/auth/callback?error=access_denied&state=' + state;
  for (const reason of ['denied', 'transaction']) {
    stage = reason;
    const { headers } = await call(path, 303, { headers: { Cookie: tx } });
    check(
      headers.get('location') === '/auth/failed/' + reason &&
        headers.get('referrer-policy') === 'no-referrer',
    );
    const cleared = headers.getSetCookie();
    check(cleared.length === 1 && cleared[0] === 'tx=' + flags + '0');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw Error();
    await checkLogin(process.argv[2], process.argv[3]);
    console.log(
      process.argv[3] === '--unbound'
        ? 'Forge login disabled.'
        : 'Forge redirect, denial and replay checks passed.',
    );
  } catch {
    console.error('Forge login check failed. Verify deployment SHA, client and HTTPS. No sign-in attempted.');
    process.exitCode = 1;
  }
}
