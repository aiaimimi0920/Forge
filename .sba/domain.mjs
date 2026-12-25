const production = 'https://forge.aiaimimi.com';
export const origin = (c) => c.server.customOrigin || c.server.url;
const check = (ok) => {
  if (!ok) throw Error('FORGE_DOMAIN_MISMATCH');
};

export function validateDomain(c, action) {
  const value = c.server.customOrigin;
  if (value === undefined || value === '') return;
  check(
    value === production && c.server.name === 'prod-forge' && ['update', 'verify', 'deploy'].includes(action),
  );
}

// Non-interactive Wrangler can overwrite conflicting DNS and Worker routes.
// Check both directions and refuse any undeclared alias or replacement.
export async function inventory(ctx, cf) {
  const { server } = ctx.request.configuration;
  const host = new URL(server.customOrigin).hostname;
  let binding = null;
  for (let page = 1; page <= 20; page++) {
    const rows = await cf(ctx, '/workers/domains?per_page=100&page=' + page);
    check(Array.isArray(rows) && rows.length <= 100);
    for (const row of rows) {
      check(typeof row.hostname === 'string' && typeof row.service === 'string');
      if (row.hostname !== host && row.service !== server.name) continue;
      check(
        !binding &&
          row.hostname === host &&
          row.service === server.name &&
          row.environment === 'production' &&
          typeof row.id === 'string' &&
          /^[a-f0-9]{32}(?:[a-f0-9]{8})?$/.test(row.id),
      );
      binding = row.id;
    }
    if (rows.length < 100) return binding;
  }
  throw Error('FORGE_DOMAIN_INVENTORY_INCOMPLETE');
}

export async function attach(ctx, cf, before) {
  const { server } = ctx.request.configuration;
  check((await inventory(ctx, cf)) === before);
  if (before) return before;
  await cf(
    ctx,
    '/workers/scripts/' + server.name + '/domains/records',
    {
      origins: [{ hostname: new URL(server.customOrigin).hostname }],
      override_scope: false,
      override_existing_origin: false,
      override_existing_dns_record: false,
    },
    'PUT',
  );
  const assigned = await inventory(ctx, cf);
  check(assigned);
  return assigned;
}

export async function checkExposure(ctx, cf, id) {
  const { server } = ctx.request.configuration;
  const exposure = await cf(ctx, '/workers/scripts/' + server.name + '/subdomain');
  check(
    id &&
      (await inventory(ctx, cf)) === id &&
      exposure.enabled === false &&
      exposure.previews_enabled === false,
  );
}
