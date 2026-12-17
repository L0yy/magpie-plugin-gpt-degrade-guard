import { randomUUID } from 'node:crypto';
import { ProbeError } from './gateway.js';
import { expectedModel, officialGPT, selectableGPTModels } from './probes.js';
import { currentSlot, parseCron } from './cron.js';
import { detectModel } from './detect.js';

const scheduleKey = 'schedule';
const pauseMs = 24 * 60 * 60 * 1000;
const accountConcurrency = 5;
const opaqueId = /^[a-z0-9_-]{43}$/i;
const jobId = /^[a-f0-9-]{36}$/i;
const modelName = /^[a-z0-9][a-z0-9._-]*$/i;
const adminKeyShape = /^[\x21-\x7e]{12,512}$/;
const defaultThreshold = 3;
const defaultModel = selectableGPTModels.includes('gpt-6.1-sol') ? 'gpt-6.1-sol' : selectableGPTModels[0];
const defaultModels = defaultModel ? [defaultModel] : [];
const officialAccount = account => account.kind === 'account' && account.provider === 'codex';
const errorCode = error => error instanceof ProbeError ? error.code : 'internal_error';

const thresholdValue = value => Number.isInteger(value) && value >= 1 && value <= 10;

function modelsValue(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 500 && value.every(id =>
    typeof id === 'string' && modelName.test(id) && officialGPT(id) && !id.toLowerCase().endsWith('-luna'));
}

function modelList(value) {
  if (!modelsValue(value)) throw new ProbeError('invalid_models');
  return [...new Set(value.map(id => id.toLowerCase()))];
}

function thresholdValueOrThrow(value) {
  if (!thresholdValue(value)) throw new ProbeError('invalid_threshold');
  return value;
}

export function createScanner({ gateway, store, now = Date.now, scorer }) {
  let active;
  let maintaining = false;
  store.repair(now());

  function settings() {
    const saved = store.get(scheduleKey);
    return {
      cron: typeof saved?.cron === 'string' ? saved.cron : '',
      models: Array.isArray(saved?.models) ? saved.models.filter(id => selectableGPTModels.includes(id)) : defaultModels,
      threshold: thresholdValue(saved?.threshold) ? saved.threshold : defaultThreshold,
      enabledAt: typeof saved?.enabledAt === 'number' ? saved.enabledAt : null,
    };
  }

  function saveSettings(input) {
    const current = settings();
    const requestedCron = input.cron === undefined ? current.cron : input.cron;
    if (typeof requestedCron !== 'string' || requestedCron.length > 128) throw new ProbeError('invalid_request');
    const cron = requestedCron.trim().replace(/\s+/g, ' ');
    if (cron && !parseCron(cron)) throw new ProbeError('invalid_cron');
    const models = modelList(input.models === undefined ? current.models : input.models);
    const threshold = thresholdValueOrThrow(input.threshold === undefined ? current.threshold : input.threshold);
    const enabledAt = cron ? (current.cron === cron && typeof current.enabledAt === 'number' ? current.enabledAt : now()) : null;
    const next = { cron, models, threshold, enabledAt };
    store.set(scheduleKey, next);
    return next;
  }

  async function pauseAccount(account, result, target) {
    const existing = store.pauseOf(account.accountId);
    if (existing) return existing;
    const at = now();
    store.addPause({
      accountId: account.accountId,
      provider: account.provider,
      label: account.label,
      model: target.model,
      reason: result.reason,
      detectedAt: at,
      expiresAt: at + pauseMs,
      status: 'pausing',
      lastError: null,
      updatedAt: at,
    });
    if (!gateway.canManage) {
      store.setPause(account.accountId, { lastError: 'admin_required', updatedAt: now() });
      return store.pauseOf(account.accountId);
    }
    try {
      await gateway.update(account, false);
      store.setPause(account.accountId, { status: 'paused', lastError: null, updatedAt: now() });
    } catch (error) {
      store.setPause(account.accountId, { lastError: errorCode(error), updatedAt: now() });
    }
    return store.pauseOf(account.accountId);
  }

  async function runBatch(id, { models, threshold, accountIds }, signal, batch) {
    const accounts = await gateway.accounts('codex', true, signal);
    const paused = new Set(store.pauses().map(record => record.accountId));
    const selected = models.map(model => model.toLowerCase());
    const eligible = accounts.filter(account => officialAccount(account) && account.enabled &&
      !paused.has(account.accountId) && (!accountIds || accountIds.has(account.accountId)));
    const planned = [];
    for (const account of eligible) {
      for (const model of selected) {
        const ref = account.models.find(ref => officialGPT(ref) && expectedModel(ref) === model);
        if (!ref) continue;
        planned.push({ ...account, model: ref, expected: model });
      }
    }
    if (!planned.length) return { targets: 0 };
    const rowIds = store.addRows(id, planned);
    const groups = new Map();
    planned.forEach((target, index) => {
      const group = groups.get(target.accountId) ?? { account: target, rows: [] };
      group.rows.push({ target, rowId: rowIds[index] });
      groups.set(target.accountId, group);
    });
    const list = [...groups.values()];
    let next = 0;
    async function worker() {
      while (!signal.aborted) {
        const group = list[next++];
        if (!group) return;
        for (const { target, rowId } of group.rows) {
          if (signal.aborted) break;
          store.markRunning(rowId);
          batch.running.add(rowId);
          let result;
          try {
            result = await detectModel({ target, probe: (item, question, stop) => gateway.probe(item, question, stop), threshold, scorer, signal });
          } finally {
            batch.running.delete(rowId);
          }
          store.record(rowId, result);
          if (result.status === 'degraded') {
            await pauseAccount(group.account, result, target);
            store.skipAccount(id, group.account.accountId, 'account_paused');
            break;
          }
          if (result.status === 'cancelled') break;
        }
      }
    }
    const results = await Promise.allSettled(Array.from(
      { length: Math.min(accountConcurrency, list.length) }, () => worker()));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return { targets: planned.length };
  }

  function start({ origin, slot, models, threshold, accountIds }) {
    if (active || maintaining) throw new ProbeError('run_busy');
    if (!models?.length) throw new ProbeError('invalid_models');
    const id = randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    store.create({ id, origin, slot, startedAt: now() });
    const batch = active = { id, origin, controller, running: new Set(), done: null };
    async function work() {
      try {
        const { targets } = await runBatch(id, { models, threshold, accountIds }, signal, batch);
        store.finish(id, signal.aborted ? 'cancelled' : 'completed', signal.aborted ? 'cancelled' : targets ? null : 'no_targets', now());
      } catch (error) {
        store.finish(id, signal.aborted ? 'cancelled' : 'failed', signal.aborted ? 'cancelled' : errorCode(error), now());
      }
    }
    batch.done = work().finally(() => { active = undefined; });
    void batch.done.catch(() => console.error('GPT degradation guard could not save a batch.'));
    return { runId: id };
  }

  async function maintainPauses() {
    const records = store.pauses();
    if (!records.length) return [];
    const accounts = (await gateway.accounts('codex', false)).filter(officialAccount);
    const byId = new Map(accounts.map(account => [account.accountId, account]));
    const restored = [];
    for (const record of records) {
      const current = byId.get(record.accountId);
      if (!current) { store.removePause(record.accountId); continue; }
      if (record.status === 'pausing') {
        if (now() >= record.expiresAt) { store.removePause(record.accountId); continue; }
        if (current.enabled === false) {
          store.setPause(record.accountId, { status: 'paused', lastError: null, updatedAt: now() });
          continue;
        }
        if (!gateway.canManage) {
          store.setPause(record.accountId, { lastError: 'admin_required', updatedAt: now() });
          continue;
        }
        try {
          await gateway.update(current, false);
          store.setPause(record.accountId, { status: 'paused', lastError: null, updatedAt: now() });
        } catch (error) {
          store.setPause(record.accountId, { lastError: errorCode(error), updatedAt: now() });
        }
        continue;
      }
      if (record.status === 'paused') {
        if (current.enabled === true) { store.removePause(record.accountId); continue; }
        if (now() < record.expiresAt) continue;
        if (!gateway.canManage) {
          store.setPause(record.accountId, { lastError: 'admin_required', updatedAt: now() });
          continue;
        }
        try {
          await gateway.update(current, true);
          store.removePause(record.accountId);
          restored.push(record);
        } catch (error) {
          store.setPause(record.accountId, { lastError: errorCode(error), updatedAt: now() });
        }
      }
    }
    return restored;
  }

  async function tick() {
    if (active || maintaining) return;
    maintaining = true;
    let due = null;
    try {
      let restored;
      try { restored = await maintainPauses(); } catch { return; }
      const current = settings();
      if (restored.length) {
        const models = current.models.length ? current.models
          : [...new Set(restored.map(record => expectedModel(record.model)).filter(id => selectableGPTModels.includes(id)))];
        if (models.length) {
          due = { origin: 'restored', slot: null, models, threshold: current.threshold,
            accountIds: new Set(restored.map(record => record.accountId)) };
        }
      } else if (current.cron && typeof current.enabledAt === 'number' && current.models.length) {
        const last = store.lastSlot();
        const since = last ? Math.max(current.enabledAt, Date.parse(last) + 60_000) : current.enabledAt;
        const slot = currentSlot(now(), current.cron, since);
        if (slot) due = { origin: 'scheduled', slot, models: current.models, threshold: current.threshold };
      }
    } finally {
      maintaining = false;
    }
    if (due) start(due);
  }

  async function enableAccount(input) {
    if (active || maintaining) throw new ProbeError('run_busy');
    const { accountId } = input;
    if (typeof accountId !== 'string' || !opaqueId.test(accountId)) throw new ProbeError('invalid_selection');
    const record = store.pauseOf(accountId);
    if (!record) throw new ProbeError('invalid_selection');
    const accounts = await gateway.accounts('codex', false);
    const account = accounts.find(item => item.accountId === accountId);
    if (!account) { store.removePause(accountId); return { enabled: false, removed: true }; }
    if (!account.enabled) {
      if (!gateway.canManage) throw new ProbeError('admin_required');
      await gateway.update(account, true);
    }
    store.removePause(accountId);
    return { enabled: true };
  }

  function saveAdminKey(input) {
    if (typeof input.key !== 'string') throw new ProbeError('invalid_admin_key');
    const key = input.key.trim();
    if (!adminKeyShape.test(key)) throw new ProbeError('invalid_admin_key');
    store.set('adminKey', key);
    gateway.setAdminKey?.(key);
    return { manage: Boolean(gateway.canManage) };
  }

  function state() {
    const current = settings();
    return {
      version: 1,
      manage: Boolean(gateway.canManage),
      settings: current,
      modelOptions: selectableGPTModels,
      active: active?.id ?? null,
      busy: maintaining,
      progress: active ? store.progress(active.id) : null,
      history: store.history(),
      paused: store.pauses(),
      now: now(),
    };
  }

  async function dispatch(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProbeError('invalid_request');
    const { op } = input;
    if (op === 'state') return state();
    if (op === 'save') return { settings: saveSettings(input) };
    if (op === 'adminKey') return saveAdminKey(input);
    if (op === 'start') {
      if (active || maintaining) throw new ProbeError('run_busy');
      const current = settings();
      const models = input.models === undefined ? current.models : modelList(input.models);
      const threshold = thresholdValueOrThrow(input.threshold === undefined ? current.threshold : input.threshold);
      if (!models.length) throw new ProbeError('invalid_models');
      return start({ origin: 'manual', slot: null, models, threshold });
    }
    if (op === 'cancel') {
      if (typeof input.runId !== 'string' || !jobId.test(input.runId)) throw new ProbeError('invalid_selection');
      if (!active || active.id !== input.runId) return { stopped: false };
      active.controller.abort();
      return { stopped: true };
    }
    if (op === 'details') {
      if (typeof input.runId !== 'string' || !jobId.test(input.runId)) throw new ProbeError('invalid_selection');
      return store.details(input.runId);
    }
    if (op === 'enable') return enableAccount(input);
    throw new ProbeError('invalid_request');
  }

  return {
    dispatch, tick, state,
    idle: () => active?.done ?? Promise.resolve(),
    busy: () => Boolean(active || maintaining),
    stop: () => active?.controller.abort(),
  };
}
