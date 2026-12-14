import { expect, test } from 'bun:test';
import { currentSlot } from '../src/cron.js';

test('five-field cron matches Beijing minutes, ranges, steps and calendar-day rules', () => {
  const at = value => Date.parse(`${value}+08:00`);
  const now = at('2026-12-09T09:40:00');
  expect(currentSlot(now, '*/15 9-10 * * 1-5')).toBe('2026-12-09T09:30:00+08:00');
  expect(currentSlot(now, '0 9 1 * 3')).toBe('2026-12-09T09:00:00+08:00');
  expect(currentSlot(now, '0 9 * * 7')).toBe('2026-12-06T09:00:00+08:00');
  expect(currentSlot(now, '0 9 * * 7', at('2026-12-07T00:00:00'))).toBeNull();
  expect(currentSlot(now, '0 9 29 2 *')).toBe('2024-02-29T09:00:00+08:00');
  for (const cron of ['60 9 * * *', '0 9, * * *', '0/0 9 * * *', '0 11-9 * * *', '0 9 * * */1/2']) {
    expect(currentSlot(now, cron)).toBeNull();
  }
});
