import { expect, test } from 'bun:test';
import { resolveAdminKey, serveGuard } from '../src/index.js';

async function freePort() {
  const socket = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const { port } = socket;
  socket.stop(true);
  return port;
}

test('the page API needs the page capability, accepts only the local origin and supports the Magpie frame', async () => {
  const port = await freePort();
  const server = serveGuard({ port, scanner: { dispatch: async body => ({ op: body.op, page: true }) } });
  const root = `http://127.0.0.1:${port}`;
  try {
    const html = await (await fetch(root)).text();
    const token = html.match(/name="gpt-degrade-page" content="([\w-]{43})"/)?.[1];
    expect(token).toBeTruthy();
    const call = (key, origin, content = true) => fetch(root + '/v1/page', { method: 'POST',
      headers: { 'X-GPT-Degrade-Page': key, ...(content ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify({ op: 'state' }),
    });
    expect((await call('x'.repeat(43), 'null')).status).toBe(403);
    expect(await (await call('x'.repeat(43), 'null')).json()).toEqual({ error: 'page_expired' });
    expect((await call(token, 'https://untrusted.invalid')).status).toBe(403);
    expect(await (await call(token, 'https://untrusted.invalid')).json()).toEqual({ error: 'forbidden' });
    expect((await call(token, 'null', false)).status).toBe(415);
    expect(await (await call(token, 'null')).json()).toEqual({ op: 'state', page: true });
    const preflight = await fetch(root + '/v1/page', { method: 'OPTIONS', headers: {
      Origin: 'null', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-gpt-degrade-page',
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('null');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('X-GPT-Degrade-Page');
    const asset = await fetch(root + '/app.js', { headers: { Origin: 'null' } });
    expect(asset.status).toBe(200);
    expect(asset.headers.get('access-control-allow-origin')).toBe('null');
    const theme = await fetch(root + '/theme.js', { headers: { Origin: 'null' } });
    expect(theme.status).toBe(200);
    expect(theme.headers.get('access-control-allow-origin')).toBe('null');
    expect((await fetch(root + '/v1/page')).status).toBe(405);
  } finally { server.stop(true); }
});

test('the management key saved from the page wins over environment and legacy fallbacks', () => {
  const env = { MAGPIE_GPT_DEGRADE_ADMIN_KEY: 'env-new', MAGPIE_MODEL_TRACE_ADMIN_KEY: 'env-old' };
  expect(resolveAdminKey({ savedKey: 'ui-key', env, legacyKey: 'legacy' })).toBe('ui-key');
  expect(resolveAdminKey({ savedKey: null, env, legacyKey: 'legacy' })).toBe('env-new');
  expect(resolveAdminKey({ savedKey: '  ', env: { MAGPIE_MODEL_TRACE_ADMIN_KEY: 'env-old' }, legacyKey: 'legacy' })).toBe('env-old');
  expect(resolveAdminKey({ savedKey: null, env: {}, legacyKey: 'legacy' })).toBe('legacy');
});

test('the page exposes the management-key form instead of requiring a file', async () => {
  const html = await Bun.file(new URL('../web/index.html', import.meta.url)).text();
  expect(html).toContain('id="adminKey"');
  expect(html).toContain('id="saveAdminKey"');
});

test('a host restart invalidates old page capabilities', async () => {
  const port = await freePort();
  const scanner = { dispatch: async () => ({ ok: true }) };
  let server = serveGuard({ port, scanner });
  const root = `http://127.0.0.1:${port}`;
  const key = async () => (await (await fetch(root)).text()).match(/name="gpt-degrade-page" content="([\w-]{43})"/)[1];
  const start = token => fetch(root + '/v1/page', { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-GPT-Degrade-Page': token, Origin: 'null',
  }, body: JSON.stringify({ op: 'start' }) });
  try {
    const previous = await key();
    server.stop(true);
    server = serveGuard({ port, scanner });
    expect((await start(previous)).status).toBe(403);
    const fresh = await key();
    expect(fresh).not.toBe(previous);
    expect(await (await start(fresh)).json()).toEqual({ ok: true });
  } finally { server.stop(true); }
});
