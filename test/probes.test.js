import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { plan, score, selectableGPTModels } from '../src/probes.js';
import examples from './traceone-examples.json' with { type: 'json' };

test('both upstream scorers and references match their pinned manifests', () => {
  for (const dir of ['../vendor/', '../vendor/traceone/']) {
    const base = new URL(dir, import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('provenance.json', base), 'utf8'));
    for (const entry of manifest.files) {
      const text = readFileSync(new URL(entry.local, base), 'utf8').replace(/\r\n/g, '\n');
      expect(createHash('sha256').update(text).digest('hex')).toBe(entry.sha256);
    }
  }
});

test('TraceOne identifies published Codex examples without using the target as a hint', () => {
  const [primary] = plan('gpt-6.1-sol');
  expect(primary.prompt).toStartWith('Return exactly one JSON array of 48');
  for (const [id, text] of Object.entries(examples)) {
    expect(score(primary, text).accepted).toBe(id);
  }
  expect(score(primary, 'not a response').accepted).toBeNull();
  expect(selectableGPTModels).toContain('gpt-6.3-astra');
  expect(selectableGPTModels.some(id => id.endsWith('-luna'))).toBe(false);
});

test('the fallback requires 180 numbers and ignores extra numbers', () => {
  const [, q] = plan('gpt-6.1-terra');
  const numbers = Array.from({length: 180}, (_, i) => i * 133 % 355 + 1);
  expect(score(q, numbers.slice(1).join(','))).toMatchObject({ accepted: null, used: 179 });
  const result = score(q, numbers.join(','));
  expect(result.used).toBe(180);
  expect(result).toEqual(score(q, [...numbers, 20, 40].join(',')));
});
