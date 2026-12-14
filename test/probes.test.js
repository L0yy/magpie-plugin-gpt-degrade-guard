import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { challenges, lunaModel, outcome, sample, score, selectableGPTModels } from '../src/probes.js';
import provenance from '../vendor/provenance.json' with { type: 'json' };

const output = question => Array.from({ length: question.expected_count }, (_, i) => i * 133 % 355 + 1).join(', ');
const accepted = model => ({ accepted: model, candidate: model, score: 0.94, reason: null });

test('bundled reference matches its origin and valid three-challenge scoring', () => {
  for (const entry of provenance.files) {
    const actual = readFileSync(new URL('../vendor/' + entry.local, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(createHash('sha256').update(actual).digest('hex')).toBe(entry.sha256);
  }
  const generated = challenges();
  expect(new Set(generated.map(question => question.expected_count)).size).toBe(3);
  expect(sample('explanation, 2, 3', 330)).toBeNull();
  expect(sample('356, 1', 330)).toBeNull();
  expect(score(generated.map(question => sample(output(question), question.expected_count)))).toHaveProperty('score');
  expect(outcome('gpt-6-luna', accepted('gpt-6-sol')).status).toBe('mismatch');
  expect(outcome('gpt-6.1-sol', accepted('gpt-6-astra')).status).toBe('mismatch');
  expect(outcome('gpt-6-luna', accepted('gpt-6-luna')).status).toBe('match');
  expect(outcome('gpt-6-luna', { accepted: null, candidate: null, score: 0, reason: 'unattributed' }).status).toBe('review');
});

test('Luna models are not offered as detection targets', () => {
  expect(selectableGPTModels).toContain('gpt-6.1-sol');
  expect(selectableGPTModels.some(model => model.endsWith('-luna'))).toBe(false);
  expect(lunaModel('gpt-5.6-luna')).toBe(true);
  expect(lunaModel('gpt-6.1-sol')).toBe(false);
});
