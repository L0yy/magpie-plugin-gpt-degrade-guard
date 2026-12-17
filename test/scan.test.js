import { expect, test } from 'bun:test';
import { createScanner } from '../src/scan.js';
import { createStore } from '../src/store.js';
import { ProbeError } from '../src/gateway.js';

const output = () => 'healthy';
const healthy = (_, text) => ({ accepted: text === 'luna' ? 'gpt-6-luna' : 'gpt-6.1-sol' });
const account = (suffix, overrides = {}) => ({
  accountId: suffix.repeat(43), provider: 'codex', kind: 'account', pin: `codex/${suffix.repeat(10)}`,
  user: `${suffix}@example.invalid`, label: `${suffix}@example.invalid`, displayLabel: `${suffix}@example.invalid`,
  enabled: true, models: ['codex/gpt-6.1-sol'], lowEffort: new Set(), ...overrides,
});
const luna = () => 'luna';

function setup({ initial = [account('a')], scorer = healthy, canManage = true } = {}) {
  let time = Date.parse('2026-12-14T10:00:00+08:00');
  const list = initial.map(item => ({ ...item }));
  const enabled = new Map(list.map(item => [item.accountId, item.enabled]));
  const calls = { probe: [], update: [] };
  let behavior = (_, question) => output(question);
  let manage = canManage;
  const gateway = {
    get canManage() { return manage; },
    setAdminKey(key) { manage = typeof key === 'string' && key.length >= 12; },
    async accounts() { return list.map(item => ({ ...item, enabled: enabled.get(item.accountId) ?? item.enabled })); },
    async probe(target, question) { calls.probe.push({ accountId: target.accountId, model: target.model }); return behavior(target, question); },
    async update(item, on) {
      calls.update.push({ accountId: item.accountId, on });
      if (!manage) throw new ProbeError('admin_required');
      enabled.set(item.accountId, on);
      return on;
    },
  };
  const store = createStore(':memory:');
  const scanner = createScanner({ gateway, store, now: () => time, scorer });
  return {
    gateway, store, scanner, calls, list, enabled,
    advance: ms => { time += ms; },
    setTime: value => { time = value; },
    setProbe: fn => { behavior = fn; },
    addAccount: item => { list.push({ ...item }); enabled.set(item.accountId, item.enabled); },
    close: () => store.close(),
  };
}

test('a confirmed Luna pause is skipped, then restored automatically after 24 hours', async () => {
  const c = setup();
  try {
    c.setProbe(luna);
    const { runId } = await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    const detail = await c.scanner.dispatch({ op: 'details', runId });
    expect(detail.run).toMatchObject({ status: 'completed', total: 1, counts: { degraded: 1 } });
    expect(detail.rows[0]).toMatchObject({ status: 'degraded', reason: 'confirmed_luna' });
    const accountId = c.list[0].accountId;
    expect(c.calls.update).toEqual([{ accountId, on: false }]);
    expect(c.enabled.get(accountId)).toBe(false);
    expect(c.store.pauses()).toMatchObject([{ accountId, status: 'paused', reason: 'confirmed_luna' }]);

    const skipped = await c.scanner.dispatch({ op: 'start' });
    await c.scanner.idle();
    expect((await c.scanner.dispatch({ op: 'details', runId: skipped.runId })).run)
      .toMatchObject({ status: 'completed', reason: 'no_targets', total: 0 });
    expect(c.calls.probe).toHaveLength(2);

    c.advance(24 * 60 * 60 * 1000);
    await c.scanner.tick();
    expect(c.calls.update).toEqual([{ accountId, on: false }, { accountId, on: true }]);
    expect(c.enabled.get(accountId)).toBe(true);
    expect(c.store.pauses()).toEqual([]);
  } finally { c.close(); }
});

test('a restored account is rechecked immediately and paused again for another day if still degraded', async () => {
  const c = setup({ initial: [account('a'), account('b')] });
  try {
    const accountId = c.list[0].accountId;
    c.setProbe((target, question) => target.accountId === accountId ? luna() : output(question));
    await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    expect(c.store.pauses()).toMatchObject([{ accountId, status: 'paused', reason: 'confirmed_luna' }]);
    expect(c.calls.probe.filter(call => call.accountId === accountId)).toHaveLength(2);

    c.advance(24 * 60 * 60 * 1000);
    await c.scanner.tick();
    await c.scanner.idle();
    expect(c.calls.update).toEqual([{ accountId, on: false }, { accountId, on: true }, { accountId, on: false }]);
    expect(c.enabled.get(accountId)).toBe(false);
    expect(c.store.pauses()).toMatchObject([{
      accountId, status: 'paused', reason: 'confirmed_luna', detectedAt: Date.parse('2026-12-15T10:00:00+08:00'),
      expiresAt: Date.parse('2026-12-16T10:00:00+08:00'),
    }]);
    expect(c.calls.probe.filter(call => call.accountId === accountId)).toHaveLength(4);
    expect(c.calls.probe.filter(call => call.accountId === c.list[1].accountId)).toHaveLength(1);
    const history = c.store.history();
    expect(history[0]).toMatchObject({ origin: 'restored', status: 'completed', total: 1, counts: { degraded: 1 } });
    expect(history[1]).toMatchObject({ origin: 'manual', counts: { healthy: 1, degraded: 1 } });
  } finally { c.close(); }
});

test('a restored account that is healthy again stays enabled and is not paused again', async () => {
  const c = setup();
  try {
    const accountId = c.list[0].accountId;
    c.setProbe(luna);
    await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    expect(c.store.pauses()).toMatchObject([{ accountId, status: 'paused' }]);

    c.setProbe((_, question) => output(question));
    c.advance(24 * 60 * 60 * 1000);
    await c.scanner.tick();
    await c.scanner.idle();
    expect(c.calls.update).toEqual([{ accountId, on: false }, { accountId, on: true }]);
    expect(c.enabled.get(accountId)).toBe(true);
    expect(c.store.pauses()).toEqual([]);
    expect(c.calls.probe).toHaveLength(3);
    expect(c.store.history()[0]).toMatchObject({ origin: 'restored', status: 'completed', total: 1, counts: { healthy: 1 } });
  } finally { c.close(); }
});

test('a healthy fingerprint does not pause the account', async () => {
  const c = setup();
  try {
    const { runId } = await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    const detail = await c.scanner.dispatch({ op: 'details', runId });
    expect(detail.run).toMatchObject({ status: 'completed', total: 1, counts: { healthy: 1 } });
    expect(detail.rows[0]).toMatchObject({ status: 'healthy', reason: null });
    expect(c.calls.update).toEqual([]);
    expect(c.store.pauses()).toEqual([]);
  } finally { c.close(); }
});

test('a non-Luna fingerprint difference does not pause the account', async () => {
  const c = setup({ scorer: () => ({ accepted: 'gpt-6-astra', candidate: 'gpt-6-astra', score: 0.99, reason: null }) });
  try {
    const { runId } = await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    const detail = await c.scanner.dispatch({ op: 'details', runId });
    expect(detail.run).toMatchObject({ status: 'completed', total: 1, counts: { non_luna: 1 } });
    expect(detail.rows[0]).toMatchObject({ status: 'non_luna', reason: 'other_model' });
    expect(c.calls.update).toEqual([]);
    expect(c.store.pauses()).toEqual([]);
  } finally { c.close(); }
});

test('a transport error is only recorded and never pauses the account', async () => {
  const c = setup();
  try {
    c.setProbe(() => { throw new ProbeError('timeout'); });
    const { runId } = await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    const detail = await c.scanner.dispatch({ op: 'details', runId });
    expect(detail.rows[0]).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(c.calls.update).toEqual([]);
    expect(c.store.pauses()).toEqual([]);
  } finally { c.close(); }
});

test('the management key can be entered from the page and unblocks a pending pause', async () => {
  const c = setup({ canManage: false });
  try {
    c.setProbe(luna);
    await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    const accountId = c.list[0].accountId;
    expect(c.store.pauses()).toMatchObject([{ accountId, status: 'pausing', lastError: 'admin_required' }]);
    expect(c.calls.update).toEqual([]);

    await expect(c.scanner.dispatch({ op: 'adminKey', key: 'short' })).rejects.toMatchObject({ code: 'invalid_admin_key' });
    const key = 'sk-magpie-key-' + 'x'.repeat(30);
    expect(await c.scanner.dispatch({ op: 'adminKey', key })).toEqual({ manage: true });
    expect(c.store.get('adminKey')).toBe(key);
    const state = await c.scanner.dispatch({ op: 'state' });
    expect(state.manage).toBe(true);
    expect(JSON.stringify(state)).not.toContain(key);

    await c.scanner.tick();
    expect(c.calls.update).toEqual([{ accountId, on: false }]);
    expect(c.enabled.get(accountId)).toBe(false);
    expect(c.store.pauses()).toMatchObject([{ accountId, status: 'paused', lastError: null }]);
  } finally { c.close(); }
});

test('a paused account can be enabled immediately from the page', async () => {
  const c = setup();
  try {
    c.setProbe(luna);
    await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    const accountId = c.list[0].accountId;
    expect(await c.scanner.dispatch({ op: 'enable', accountId })).toEqual({ enabled: true });
    expect(c.calls.update).toEqual([{ accountId, on: false }, { accountId, on: true }]);
    expect(c.enabled.get(accountId)).toBe(true);
    expect(c.store.pauses()).toEqual([]);
  } finally { c.close(); }
});

test('scheduled checks cover every enabled official account, including newly added ones', async () => {
  const c = setup({ initial: [account('a'), account('b', { enabled: false })] });
  try {
    const a = c.list[0].accountId;
    const b = c.list[1].accountId;
    await c.scanner.dispatch({ op: 'save', cron: '0 9 * * *', models: ['gpt-6.1-sol'] });
    const added = account('c');
    c.addAccount(added);
    c.setTime(Date.parse('2026-12-15T09:00:00+08:00'));
    await c.scanner.tick();
    await c.scanner.idle();
    const history = c.store.history();
    expect(history[0]).toMatchObject({ origin: 'scheduled', status: 'completed', total: 2 });
    const detail = await c.scanner.dispatch({ op: 'details', runId: history[0].id });
    expect(new Set(detail.rows.map(row => row.accountId))).toEqual(new Set([a, added.accountId]));
    expect(detail.rows.every(row => row.status === 'healthy')).toBe(true);
    expect(c.calls.probe.some(call => call.accountId === b)).toBe(false);
    expect(c.calls.probe).toHaveLength(2);
  } finally { c.close(); }
});

test('up to five accounts are checked concurrently', async () => {
  const c = setup({ initial: ['a', 'b', 'c', 'd', 'e', 'f'].map(suffix => account(suffix)) });
  try {
    let inFlight = 0;
    let peak = 0;
    c.setProbe(async (_, question) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 10));
      inFlight -= 1;
      return output(question);
    });
    const { runId } = await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
    await c.scanner.idle();
    expect(peak).toBe(5);
    const detail = await c.scanner.dispatch({ op: 'details', runId });
    expect(detail.rows).toHaveLength(6);
    expect(detail.rows.every(row => row.status === 'healthy')).toBe(true);
  } finally { c.close(); }
});

test('settings validate cron and model selection', async () => {
  const c = setup();
  try {
    await expect(c.scanner.dispatch({ op: 'save', cron: 'bad', models: ['gpt-6.1-sol'] }))
      .rejects.toMatchObject({ code: 'invalid_cron' });
    await expect(c.scanner.dispatch({ op: 'save', cron: '', models: ['gpt-6-luna'] }))
      .rejects.toMatchObject({ code: 'invalid_models' });
    await expect(c.scanner.dispatch({ op: 'save', cron: '', models: [] }))
      .rejects.toMatchObject({ code: 'invalid_models' });
    expect(await c.scanner.dispatch({ op: 'save', cron: '', models: ['gpt-6.1-sol'] }))
      .toMatchObject({ settings: { cron: '', models: ['gpt-6.1-sol'] } });
  } finally { c.close(); }
});

test('the scanner persists both rounds and only pauses for consistent Luna evidence', async () => {
  for (const confirmed of [false, true]) {
    let rounds = 0;
    const c = setup({ scorer: () => {
      const model = ++rounds === 1 || confirmed ? 'gpt-6-luna' : 'gpt-6.1-sol';
      return { accepted: model, candidate: model, score: 0.99, reason: null };
    } });
    try {
      const { runId } = await c.scanner.dispatch({ op: 'start', models: ['gpt-6.1-sol'] });
      await c.scanner.idle();
      const { rows } = await c.scanner.dispatch({ op: 'details', runId });
      expect(rows[0].status).toBe(confirmed ? 'degraded' : 'unsure');
      expect(rows[0].evidence).toHaveLength(2);
      expect(c.calls.update).toHaveLength(confirmed ? 1 : 0);
    } finally { c.close(); }
  }
});

test('removed models cannot be selected or run by saved schedules', async () => {
  const c = setup();
  try {
    for (const id of ['gpt-5.4', 'gpt-5.5']) {
      expect(c.scanner.state().modelOptions).not.toContain(id);
      await expect(c.scanner.dispatch({ op: 'start', models: [id] })).rejects.toMatchObject({ code: 'invalid_models' });
    }
    c.store.set('schedule', { models: ['gpt-5.4', 'gpt-5.5'], cron: '* * * * *', enabledAt: 0 });
    expect(c.scanner.state().settings.models).toEqual([]);
    await c.scanner.tick();
    expect(c.scanner.state().active).toBeNull();
    expect(c.calls.probe).toHaveLength(0);
  } finally { c.close(); }
});

test('saved 529 threshold pauses the pinned account for 24 hours', async () => {
  const c = setup();
  try {
    await c.scanner.dispatch({ op: 'save', threshold: 4 });
    c.setProbe(() => { throw new ProbeError('overloaded', 529); });
    const { runId } = await c.scanner.dispatch({ op: 'start' });
    await c.scanner.idle();
    const { rows } = await c.scanner.dispatch({ op: 'details', runId });
    expect(rows[0]).toMatchObject({ status: 'degraded', reason: 'http_529' });
    expect(c.calls.probe).toHaveLength(4);
    expect(c.calls.update).toEqual([{ accountId: c.list[0].accountId, on: false }]);
    const [pause] = c.store.pauses();
    expect(pause.expiresAt - pause.detectedAt).toBe(86400000);
    await expect(c.scanner.dispatch({ op: 'save', threshold: 0 })).rejects.toMatchObject({ code: 'invalid_threshold' });
  } finally { c.close(); }
});
