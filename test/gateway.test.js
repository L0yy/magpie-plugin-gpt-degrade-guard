import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createGateway, ProbeError } from '../src/gateway.js';

const pin = 'codex/acct1';
const accountId = createHmac('sha256', 'secret').update(pin).digest('base64url');
const upstream = (on, models = true) => ({
  provider: 'codex', id: 'acct1', pin, kind: 'account', user: 'me@example.com', label: 'me@example.com', on,
  ...(models ? { models: [{ id: 'gpt-6.1-sol', reasoning_levels: ['low', 'high'] }, 'gpt-6.2-sol'] } : {}),
});

test('accounts are validated, HMAC-identified and keep model refs and low-effort levels', async () => {
  const gateway = createGateway({ url: '127.0.0.1:3425', secret: 'secret', fetcher: async () => Response.json({ data: [
    upstream(true), { ...upstream(true), pin: 'codex/wrong' }, { ...upstream(true), id: 'key1', pin: 'codex/key1', kind: 'key' },
  ] }) });
  const rows = await gateway.accounts('codex', true);
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.accountId === accountId)).toMatchObject({
    provider: 'codex', kind: 'account', pin, user: 'me@example.com', enabled: true,
    models: ['codex/gpt-6.1-sol', 'codex/gpt-6.2-sol'],
  });
  expect(rows.find(row => row.accountId === accountId).lowEffort.has('codex/gpt-6.1-sol')).toBe(true);
});

test('probe pins the account, returns the completion and preserves a 529 status', async () => {
  const seen = [];
  let status = 200;
  const gateway = createGateway({ url: '127.0.0.1:3425', secret: 'secret', fetcher: async (url, options) => {
    seen.push({ url, options });
    if (status !== 200) return new Response('overloaded', { status });
    return Response.json({ id: 'chatcmpl-1', choices: [{ finish_reason: 'stop', message: { content: '1, 2, 3' } }] });
  } });
  const target = { pin, provider: 'codex', model: 'codex/gpt-6.1-sol', lowEffort: new Set() };
  expect(await gateway.probe(target, { prompt: 'question', expected_count: 3 })).toBe('1, 2, 3');
  const call = seen[0];
  expect(call.url).toEndWith('/v1/chat/completions');
  expect(call.options.headers['X-Magpie-Account']).toBe(pin);
  expect(JSON.parse(call.options.body).model).toBe('codex/gpt-6.1-sol');
  await expect(gateway.probe(target, { prompt: 'question', expected_count: 3 })).resolves.toBe('1, 2, 3');
  status = 529;
  await expect(gateway.probe(target, { prompt: 'question', expected_count: 3 })).rejects.toMatchObject({ code: 'overloaded', httpStatus: 529 });
});

test('admin key is optional at runtime and update verifies the readback', async () => {
  let enabled = true;
  const writes = [];
  const fetcher = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/magpie/accounts') return Response.json({ data: [upstream(enabled, false)] });
    if (path === '/v1/magpie/admin/login/off') {
      writes.push({ auth: options.headers.Authorization, body: JSON.parse(options.body) });
      enabled = false;
      return Response.json({});
    }
    throw new Error('unexpected ' + path);
  };
  const gateway = createGateway({ url: '127.0.0.1:3425', secret: 'secret', fetcher });
  const [account] = await gateway.accounts('codex', false);
  expect(gateway.canManage).toBe(false);
  await expect(gateway.update(account, false)).rejects.toMatchObject({ code: 'admin_required' });
  gateway.setAdminKey('sk-magpie-key-admin');
  expect(gateway.canManage).toBe(true);
  expect(await gateway.update(account, false)).toBe(false);
  expect(writes).toEqual([{ auth: 'Bearer sk-magpie-key-admin', body: { agent: 'codex', user: 'me@example.com' } }]);
  expect((await gateway.accounts('codex', false))[0].enabled).toBe(false);
});
