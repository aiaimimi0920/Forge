// Anonymous readiness check only. A real user signs in via the system browser.
import { checkLogin } from '../tests/managed-oidc.js';

const origin = 'https://forge.aiaimimi.com';
const client = '410d59004c6200cc891F355e2e0c531Fb2A54B15EC36a2aec0bfE624d0FFb345';
const issuer = 'https://auth.aiaimimi.com';
async function read(url, status) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
  if (response.status !== status) throw Error();
  return response;
}
async function inspectApp(auth) {
  const response = await read(auth, 302);
  const page = new URL(response.headers.get('location'), issuer);
  if (
    page.origin !== issuer ||
    page.username ||
    page.password ||
    page.pathname !== '/identity/v1/view/authorize' ||
    page.searchParams.has('error')
  )
    throw Error();
  const html = await (await read(page, 200)).text();
  if (!/appName.{0,30}Forge · 算法熔炉/.test(html)) throw Error();
}
try {
  if (process.argv[2] !== origin || process.argv.length > 4) throw Error();
  const revision = process.argv[3] ?? (await (await read(origin + '/health', 200)).json()).revision;
  await checkLogin(revision, client, fetch, inspectApp);
  console.log('Forge NAccount application and anonymous OAuth checks passed. No user signed in.');
} catch {
  // Network errors can contain OAuth parameters; never echo the URL.
  console.error('Check Forge revision, client registration and NAccount availability.');
  process.exitCode = 1;
}
