import { expect, test } from 'bun:test';
import { detectModel } from '../src/detect.js';
import { ProbeError } from '../src/gateway.js';

const target = { model: 'codex/gpt-6.1-sol', expected: 'gpt-6.1-sol' };
const output = question => Array.from({ length: question.expected_count }, (_, i) => i * 133 % 355 + 1).join(', ');
const accepted = (model, score = 0.99) => ({ accepted: model, candidate: model, score, reason: null });
const overloaded = () => { throw new ProbeError('overloaded', 529); };

test('three consecutive 529 responses are enough to call the account degraded', async () => {
  let calls = 0;
  const result = await detectModel({ target, threshold: 3, probe: async () => { calls += 1; overloaded(); } });
  expect(result).toMatchObject({ status: 'degraded', reason: 'http_529' });
  expect(calls).toBe(3);
});

test('the configured 529 streak threshold is respected', async () => {
  let calls = 0;
  const result = await detectModel({ target, threshold: 5, probe: async () => { calls += 1; overloaded(); } });
  expect(result).toMatchObject({ status: 'degraded', reason: 'http_529' });
  expect(calls).toBe(5);
});

test('a successful request breaks the 529 streak and the fingerprint decides', async () => {
  let calls = 0;
  const result = await detectModel({ target, threshold: 3, scorer: () => accepted('gpt-6.1-sol'), probe: async (_, question) => {
    calls += 1;
    if (calls <= 2) overloaded();
    return output(question);
  } });
  expect(result).toMatchObject({ status: 'healthy' });
  expect(calls).toBe(5);
});

test('two successes followed by three consecutive 529 responses still degrade', async () => {
  let calls = 0;
  const result = await detectModel({ target, threshold: 3, scorer: () => accepted('gpt-6.1-sol'), probe: async (_, question) => {
    calls += 1;
    if (calls <= 2) return output(question);
    overloaded();
  } });
  expect(result).toMatchObject({ status: 'degraded', reason: 'http_529' });
  expect(calls).toBe(5);
});

test('a first-round Luna model degrades the account without a confirming round', async () => {
  let calls = 0;
  const result = await detectModel({ target, threshold: 3, scorer: () => accepted('gpt-6-luna'), probe: async (_, question) => {
    calls += 1;
    return output(question);
  } });
  expect(result).toMatchObject({ status: 'degraded', reason: 'fingerprint_mismatch' });
  expect(result.evidence).toHaveLength(1);
  expect(calls).toBe(3);
});

test('a first-round non-Luna model is not degraded, including a near model', async () => {
  for (const model of ['gpt-6-astra', 'gpt-6.2-sol']) {
    const result = await detectModel({ target, threshold: 3, scorer: () => accepted(model), probe: async (_, question) => output(question) });
    expect(result).toMatchObject({ status: 'non_luna', reason: 'other_model' });
  }
});

test('a round without an accepted model stays inconclusive', async () => {
  const result = await detectModel({ target, threshold: 3, scorer: () => ({ accepted: null, candidate: null, score: 0.2, reason: 'unattributed' }), probe: async (_, question) => output(question) });
  expect(result).toMatchObject({ status: 'unsure', reason: 'unattributed' });
});

test('errors other than 529 fail the check without degrading', async () => {
  const result = await detectModel({ target, threshold: 3, probe: async () => { throw new ProbeError('timeout'); } });
  expect(result).toMatchObject({ status: 'failed', reason: 'timeout' });
});

test('a truncated answer with too few numbers stays inconclusive', async () => {
  const result = await detectModel({ target, threshold: 3, probe: async () => '1, 2, 3' });
  expect(result).toMatchObject({ status: 'unsure', reason: 'invalid_sample' });
});

test('an aborted check is cancelled', async () => {
  const controller = new AbortController();
  const result = await detectModel({ target, threshold: 3, signal: controller.signal, probe: async () => { controller.abort(); throw new ProbeError('cancelled'); } });
  expect(result).toMatchObject({ status: 'cancelled', reason: 'cancelled' });
});
