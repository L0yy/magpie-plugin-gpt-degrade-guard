import { Database } from 'bun:sqlite';
import { chmodSync } from 'node:fs';

export const outcomes = ['pending', 'running', 'healthy', 'non_luna', 'degraded', 'unsure', 'failed', 'skipped', 'cancelled'];

export function createStore(path) {
  const db = new Database(path, { strict: true });
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, origin TEXT NOT NULL, slot TEXT UNIQUE,
      startedAt INTEGER NOT NULL, finishedAt INTEGER, status TEXT NOT NULL, reason TEXT
    );
    CREATE TABLE IF NOT EXISTS rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      accountId TEXT NOT NULL, provider TEXT NOT NULL, label TEXT NOT NULL, model TEXT NOT NULL, expected TEXT,
      status TEXT NOT NULL, reason TEXT, evidence TEXT,
      UNIQUE(runId, accountId, model)
    );
    CREATE INDEX IF NOT EXISTS rows_run ON rows(runId, id);
    CREATE TABLE IF NOT EXISTS pauses (
      accountId TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL, model TEXT, reason TEXT,
      detectedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, status TEXT NOT NULL, lastError TEXT, updatedAt INTEGER NOT NULL
    );
  `);
  const get = (sql, ...args) => db.query(sql).get(...args);
  const all = (sql, ...args) => db.query(sql).all(...args);
  const run = (sql, ...args) => db.query(sql).run(...args);
  const stored = value => value && ({ ...value, evidence: value.evidence ? JSON.parse(value.evidence) : undefined });

  function summary(value) {
    if (!value) return null;
    const counts = Object.fromEntries(outcomes.map(status => [status, 0]));
    for (const { status, count } of all('SELECT status, COUNT(*) AS count FROM rows WHERE runId = ? GROUP BY status', value.id)) {
      counts[status] = count;
    }
    return { ...value, counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0) };
  }

  return {
    close: () => db.close(),
    get(key) { const value = get('SELECT value FROM settings WHERE key = ?', key); return value ? JSON.parse(value.value) : null; },
    set(key, value) { run('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value)); },
    repair(now) {
      db.transaction(() => {
        run("UPDATE rows SET status = 'cancelled', reason = 'host_restarted' WHERE status IN ('pending', 'running') AND runId IN (SELECT id FROM runs WHERE status = 'running')");
        run("UPDATE runs SET status = 'cancelled', reason = 'host_restarted', finishedAt = ? WHERE status = 'running'", now);
      })();
    },
    lastSlot() {
      const saved = get("SELECT value FROM settings WHERE key = 'lastScheduledSlot'");
      return saved ? JSON.parse(saved.value) : get('SELECT MAX(slot) AS value FROM runs').value;
    },
    create(value) {
      db.transaction(() => {
        run("INSERT INTO runs (id, origin, slot, startedAt, status) VALUES (?, ?, ?, ?, 'running')",
          value.id, value.origin, value.slot, value.startedAt);
        if (value.slot) run("INSERT INTO settings VALUES ('lastScheduledSlot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(value.slot));
      })();
    },
    addRows(id, targets) {
      const insert = db.query('INSERT INTO rows (runId, accountId, provider, label, model, expected, status) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id');
      return db.transaction(() => targets.map(target =>
        insert.get(id, target.accountId, target.provider, target.label, target.model, target.expected, 'pending').id))();
    },
    markRunning(rowId) {
      run("UPDATE rows SET status = 'running' WHERE id = ? AND status = 'pending'", rowId);
    },
    record(rowId, result) {
      run("UPDATE rows SET status = ?, reason = ?, evidence = ? WHERE id = ? AND status IN ('pending', 'running')",
        result.status, result.reason ?? null, result.evidence ? JSON.stringify(result.evidence) : null, rowId);
    },
    skipAccount(runId, accountId, reason) {
      run("UPDATE rows SET status = 'skipped', reason = ? WHERE runId = ? AND accountId = ? AND status = 'pending'", reason, runId, accountId);
    },
    finish(id, status, reason, now) {
      db.transaction(() => {
        const pendingStatus = status === 'cancelled' ? 'cancelled' : 'failed';
        run("UPDATE rows SET status = ?, reason = ? WHERE runId = ? AND status IN ('pending', 'running')",
          pendingStatus, status === 'cancelled' ? 'cancelled' : reason ?? 'incomplete', id);
        run('UPDATE runs SET status = ?, reason = ?, finishedAt = ? WHERE id = ? AND status = ?', status, reason, now, id, 'running');
        run('DELETE FROM runs WHERE finishedAt < ?', now - 30 * 86_400_000);
      })();
    },
    history() {
      return all('SELECT * FROM runs ORDER BY startedAt DESC, rowid DESC LIMIT 10').map(summary);
    },
    details(id) {
      const value = summary(get('SELECT * FROM runs WHERE id = ?', id));
      if (!value) return { run: null, rows: [] };
      return { run: value, rows: all('SELECT * FROM rows WHERE runId = ? ORDER BY id', id).map(stored) };
    },
    progress(id) {
      const value = get(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN status NOT IN ('pending', 'running') THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running
        FROM rows WHERE runId = ?`, id);
      const total = value?.total ?? 0, completed = value?.completed ?? 0, running = value?.running ?? 0;
      return { total, completed, running, pending: total - completed - running };
    },
    pauses: () => all('SELECT * FROM pauses ORDER BY detectedAt DESC, accountId').map(value => ({ ...value })),
    pauseOf: accountId => get('SELECT * FROM pauses WHERE accountId = ?', accountId),
    addPause(record) {
      run('INSERT INTO pauses (accountId, provider, label, model, reason, detectedAt, expiresAt, status, lastError, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        record.accountId, record.provider, record.label, record.model ?? null, record.reason ?? null, record.detectedAt, record.expiresAt,
        record.status, record.lastError ?? null, record.updatedAt);
    },
    setPause(accountId, fields = {}) {
      const allowed = ['model', 'reason', 'label', 'status', 'lastError', 'expiresAt', 'updatedAt'];
      const entries = Object.entries(fields);
      if (entries.some(([key]) => !allowed.includes(key))) throw new Error('Unexpected pause field');
      if (!entries.length) return;
      run('UPDATE pauses SET ' + entries.map(([key]) => `${key} = ?`).join(', ') + ' WHERE accountId = ?',
        ...entries.map(([, value]) => value), accountId);
    },
    removePause(accountId) { run('DELETE FROM pauses WHERE accountId = ?', accountId); },
  };
}
