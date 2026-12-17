import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createGateway, ProbeError } from '../src/gateway.js';

const pin = 'codex/acct1';
const accountId = createHmac('sha256', 'secret').update(pin).digest('base64url');
const encoder = new TextEncoder();
const sseEvent = content => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`;
const streamed = (chunks, onCancel) => new Response(new ReadableStream({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    controller.close();
  },
  cancel() { onCancel?.(); },
}), { headers: { 'Content-Type': 'text/event-stream' } });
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
  expect(call.options.timeout).toBe(0);
  await expect(gateway.probe(target, { prompt: 'question', expected_count: 3 })).resolves.toBe('1, 2, 3');
  status = 529;
  await expect(gateway.probe(target, { prompt: 'question', expected_count: 3 })).rejects.toMatchObject({ code: 'overloaded', httpStatus: 529 });
});

test('a transient gateway connection failure is retried only for account lists', async () => {
  let accountCalls = 0;
  let probeCalls = 0;
  const gateway = createGateway({ url: '127.0.0.1:3425', secret: 'secret', fetcher: async url => {
    if (url.includes('/v1/magpie/accounts')) {
      accountCalls += 1;
      if (accountCalls === 1) throw new TypeError('The socket connection was closed unexpectedly.');
      return Response.json({ data: [upstream(true)] });
    }
    probeCalls += 1;
    if (probeCalls === 1) throw new TypeError('The socket connection was closed unexpectedly.');
    return Response.json({ id: 'chatcmpl-1', choices: [{ finish_reason: 'stop', message: { content: '1, 2, 3' } }] });
  } });
  const target = { pin, provider: 'codex', model: 'codex/gpt-6.1-sol', lowEffort: new Set() };
  expect(await gateway.accounts('codex', false)).toHaveLength(1);
  expect(accountCalls).toBe(2);
  await expect(gateway.probe(target, { prompt: 'question' })).rejects.toMatchObject({ code: 'gateway_unavailable' });
  expect(probeCalls).toBe(1);
});

test('a streamed probe concatenates deltas and asks the gateway to stream', async () => {
  let body;
  const gateway = createGateway({ url: '127.0.0.1:3425', secret: 'secret', fetcher: async (url, options) => {
    body = JSON.parse(options.body);
    return streamed([sseEvent('1, 2, '), sseEvent('3'), 'data: [DONE]\n\n']);
  } });
  const target = { pin, provider: 'codex', model: 'codex/gpt-6.1-sol', lowEffort: new Set() };
  expect(await gateway.probe(target, { prompt: 'question', expected_count: 100 })).toBe('1, 2, 3');
  expect(body.stream).toBe(true);
});

test('a streamed probe keeps reading until the response finishes even after enough numbers arrive', async () => {
  const numbers = count => Array.from({ length: count }, (_, index) => index % 355 + 1).join(', ');
  const first = numbers(100) + ', ';
  const second = numbers(100) + ', ';
  const third = numbers(100);
  let cancelled = false;
  const gateway = createGateway({ url: '127.0.0.1:3425', secret: 'secret', fetcher: async () =>
    streamed([sseEvent(first), sseEvent(second), sseEvent(third)], () => { cancelled = true; }) });
  const target = { pin, provider: 'codex', model: 'codex/gpt-6.1-sol', lowEffort: new Set() };
  const result = await gateway.probe(target, { prompt: 'question', expected_count: 330 });
  expect(result).toBe(first + second + third);
  expect(cancelled).toBe(false);
});

test('failed probes never retry', async () => {
  let calls = 0;
  const gateway = createGateway({ url: '127.0.0.1:3425', secret: 'secret', fetcher: async () => {
    calls += 1;
    throw new TypeError('The socket connection was closed unexpectedly.');
  } });
  const target = { pin, provider: 'codex', model: 'codex/gpt-6.1-sol', lowEffort: new Set() };
  await expect(gateway.probe(target, { prompt: 'question', expected_count: 3 }))
    .rejects.toMatchObject({ code: 'gateway_unavailable' });
  expect(calls).toBe(1);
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

const probeTarget = { pin, model: 'codex/gpt-6.1-sol' };
const challenge = { prompt: 'numbers', expected_count: 3 };
const local = { url: '127.0.0.1:3425', secret: 'secret' };

test('a silent stream times out without treating a heartbeat as content', async () => {
  let calls = 0;
  const gateway = createGateway({ ...local, idleTimeout: 30, fetcher: async () => {
    if (++calls > 1) return streamed([sseEvent('1, 2, 3'), 'data: [DONE]\n\n']);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(': ping\n\n')); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await expect(gateway.probe(probeTarget, challenge)).rejects.toMatchObject({ code: 'timeout' });
  expect(calls).toBe(1);
});

test('a split final number is kept intact and the stream closes without DONE', async () => {
  let closed = false;
  const gateway = createGateway({ ...local, fetcher: async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseEvent('1, 2, 3')));
      controller.enqueue(encoder.encode(sseEvent('55, ')));
    },
    cancel() { closed = true; },
  }), { headers: { 'Content-Type': 'text/event-stream' } }) });
  expect(await gateway.probe(probeTarget, challenge)).toBe('1, 2, 355, ');
  expect(closed).toBe(true);
});

test('HTTP failures never retry a model request', async () => {
  for (const status of [503, 429, 403, 529]) {
    let calls = 0;
    const gateway = createGateway({ ...local, fetcher: async () => {
      if (++calls === 1) return new Response('', { status, headers: { 'Retry-After': '0' } });
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    } });
    await expect(gateway.probe(probeTarget, challenge)).rejects.toMatchObject({ httpStatus: status });
    expect(calls).toBe(1);
  }
});

test('loopback HTTP stops on a stalled SSE body and keeps the account pin', async () => {
  const pins = [];
  let timer;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    pins.push(request.headers.get('X-Magpie-Account'));
    if (pins.length > 1) return streamed([sseEvent('10, 20, 30, ')]);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(': heartbeat\n\n'));
        timer = setTimeout(() => controller.close(), 2000);
      },
      cancel() { clearTimeout(timer); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  try {
    const gateway = createGateway({ ...local, url: server.url.href, idleTimeout: 150 });
    await expect(gateway.probe(probeTarget, challenge)).rejects.toMatchObject({ code: 'timeout' });
    expect(pins).toEqual([pin]);
  } finally {
    clearTimeout(timer);
    server.stop(true);
  }
});

test('socket timeout is distinct from connection failure and user cancellation', async () => {
  const gateway = createGateway({ ...local, networkRetries: 0, fetcher: async () => {
    throw new DOMException('Timed out', 'TimeoutError');
  } });
  await expect(gateway.probe(probeTarget, challenge)).rejects.toMatchObject({ code: 'timeout' });
  await expect(gateway.probe(probeTarget, challenge, AbortSignal.abort())).rejects.toMatchObject({ code: 'cancelled' });
});
