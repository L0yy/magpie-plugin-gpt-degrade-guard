import { expect, test } from 'bun:test';
import { detectModel } from '../src/detect.js';
import { createGateway, ProbeError } from '../src/gateway.js';
import examples from './traceone-examples.json' with { type: 'json' };

const target = { pin: 'codex/demo', model: 'codex/gpt-6.1-terra', expected: 'gpt-6.1-terra' };
const luna = 'gpt-6-luna';
const overload = new ProbeError('overloaded', 529);

async function check(answers, threshold = 3) {
  const calls = [];
  const result = await detectModel({ target, threshold, probe: (item, q) => {
    calls.push(q.method);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  }, scorer: (_, accepted) => ({ accepted }) });
  return { calls, result };
}

test('production TraceOne prompt, account and low effort reach the gateway once', async () => {
  const sent = [];
  const gateway = createGateway({ url: 'localhost:3425', fetcher: async (_, options) => {
    sent.push({ pin: options.headers['X-Magpie-Account'], ...JSON.parse(options.body) });
    return Response.json({ choices: [{ message: { content: examples[target.expected] } }] });
  } });
  const result = await detectModel({ target: { ...target, lowEffort: new Set([target.model]) }, probe: gateway.probe });
  expect(result.status).toBe('healthy');
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ pin: target.pin, model: target.model, reasoning_effort: 'low', max_tokens: 1024 });
  expect(sent[0].messages[0].content).toStartWith('Return exactly one JSON array of 48');
});

test('a malformed answer uses the 180-number fallback once, never a third request', async () => {
  const calls = [];
  const result = await detectModel({ target, probe: (_, q) => { calls.push(q); return '1,2,3'; } });
  expect(calls.map(q => q.method)).toEqual(['TraceOne', 'ModelTrace']);
  expect(calls[1].expected_count).toBe(180);
  expect(result).toMatchObject({ status: 'unsure', reason: 'invalid_sample' });
});

test('only confirmed Luna evidence from both methods pauses an account', async () => {
  for (const [a, b, status] of [
    [luna, luna, 'degraded'], [luna, null, 'unsure'], [null, luna, 'unsure'],
    [luna, target.expected, 'unsure'], [null, target.expected, 'healthy'], [null, null, 'unsure'],
  ]) {
    const { calls, result } = await check([a, b]);
    expect(calls).toEqual(['TraceOne', 'ModelTrace']);
    expect(result.status).toBe(status);
    expect(result.evidence).toHaveLength(2);
  }
  const other = await check(['gpt-6-sol']);
  expect(other.result.status).toBe('non_luna');
  expect(other.calls).toEqual(['TraceOne']);
});

test('529 is bounded at the configured threshold in either phase', async () => {
  for (const threshold of [1, 3, 5, 10]) {
    const { calls, result } = await check(Array(threshold).fill(overload), threshold);
    expect(result).toMatchObject({ status: 'degraded', reason: 'http_529' });
    expect(calls).toHaveLength(threshold);
  }
  const fallback = await check([null, overload, overload, overload]);
  expect(fallback.result.reason).toBe('http_529');
  expect(fallback.calls).toEqual(['TraceOne', 'ModelTrace', 'ModelTrace', 'ModelTrace']);
});

test('a successful primary answer resets the overload streak', async () => {
  const { calls, result } = await check([overload, overload, null, overload, overload, target.expected]);
  expect(result.status).toBe('healthy');
  expect(calls).toHaveLength(6);
});

test('network errors stop immediately, including in the fallback', async () => {
  for (const code of ['timeout', 'gateway_unavailable', 'rate_limited', 'stream_interrupted']) {
    const failure = new ProbeError(code);
    const first = await check([failure]);
    expect(first.calls).toHaveLength(1);
    expect(first.result).toMatchObject({ status: 'failed', reason: code });
    const second = await check([luna, failure]);
    expect(second.calls).toHaveLength(2);
    expect(second.result).toMatchObject({ status: 'unsure', reason: code });
  }
});

test('cancelled checks never start another probe', async () => {
  const controller = new AbortController();
  let calls = 0;
  const result = await detectModel({ target, signal: controller.signal, probe: () => {
    calls++;
    controller.abort();
    throw overload;
  } });
  expect(result.status).toBe('cancelled');
  expect(calls).toBe(1);
});
