import Database from 'better-sqlite3';
import { writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { IncomingMessage, ScheduledTask, CakeSettings } from './types.js';
import {
  CakeSettingsSchema, DEFAULT_SETTINGS, normalizeSettings, redactSecrets,
  MAX_SKILL_BYTES,
} from './types.js';
import { isPathInside, canonicalPath, readBytesNoFollow, readFileNoFollow } from './security.js';
import { log } from './logger.js';

let db: Database.Database;
let dataDir: string;

export function initDb(dir: string): void {
  dataDir = dir;
  mkdirSync(dir, { recursive: true });
  db = new Database(join(dir, 'store.db'));
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      sender_id TEXT,
      sender_name TEXT,
      content TEXT,
      timestamp INTEGER NOT NULL,
      seq INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_msg_chat ON messages(chat_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_msg_chat_seq ON messages(chat_id, seq);

    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      task TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      context_mode TEXT DEFAULT 'chat',
      next_run TEXT,
      status TEXT DEFAULT 'active',
      last_run TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      recurring INTEGER DEFAULT 1,
      system INTEGER DEFAULT 0,
      system_key TEXT
    );

    CREATE TABLE IF NOT EXISTS rate_limits (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      window_start INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Monotonic message sequence. SQLite reuses rowids after the highest row is
    -- deleted (for example by retention pruning), which would make a persisted
    -- rowid cursor skip every new message. This table is never pruned, so its
    -- AUTOINCREMENT values remain strictly increasing.
    CREATE TABLE IF NOT EXISTS message_seq (
      id INTEGER PRIMARY KEY AUTOINCREMENT
    );

    -- Tables of the feature modules.
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, title TEXT NOT NULL, who TEXT, due TEXT, source TEXT,
      status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, done_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, due);
    CREATE TABLE IF NOT EXISTS cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      message_id INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS price_watches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL, url TEXT NOT NULL, target REAL, currency TEXT,
      last_price REAL, lowest REAL, notified_price REAL, schedule_id INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, goal TEXT NOT NULL, notes TEXT NOT NULL,
      status TEXT NOT NULL, options TEXT, round TEXT, schedule_id INTEGER, until TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mail_routines (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, subject TEXT,
      action TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS watch_rules (sender TEXT PRIMARY KEY, verdict TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS watch_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, ref TEXT NOT NULL,
      sender TEXT, title TEXT NOT NULL, summary TEXT, importance TEXT NOT NULL,
      status TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_watch_items_created ON watch_items(created_at);
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY, number TEXT NOT NULL, callee TEXT NOT NULL, goal TEXT NOT NULL,
      status TEXT NOT NULL, ended_reason TEXT, summary TEXT, cost REAL, created_at INTEGER NOT NULL, ended_at INTEGER);
    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, vendor TEXT NOT NULL, date TEXT NOT NULL,
      total REAL, currency TEXT, tax REAL, category TEXT NOT NULL,
      payment_method TEXT, title TEXT, due_date TEXT, notes TEXT, items TEXT,
      file_path TEXT NOT NULL, remote_path TEXT, created_at INTEGER NOT NULL,
      remind INTEGER NOT NULL DEFAULT 0, paid_at INTEGER, reminded_at INTEGER,
      warranty_until TEXT, warranty_noted INTEGER);
    CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts(date);
    CREATE TABLE IF NOT EXISTS usage_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      lane TEXT NOT NULL,
      label TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_log(ts);
    CREATE TABLE IF NOT EXISTS vault (
      name TEXT PRIMARY KEY, kind TEXT NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL,
      data BLOB NOT NULL, updated_at INTEGER NOT NULL);
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sched_due ON schedules(status, next_run);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sched_system_key
      ON schedules(system_key) WHERE system_key IS NOT NULL;
  `);

  // FTS5 virtual table for message search. Unindexed columns keep them queryable
  // for filtering without tokenising. Triggers keep it in sync automatically.
  // Wrapped in try/catch because FTS5 requires the SQLite build to include it —
  // if unavailable, search_messages degrades to a LIKE query.
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        sender_name UNINDEXED,
        chat_id UNINDEXED,
        timestamp UNINDEXED,
        message_id UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts (content, sender_name, chat_id, timestamp, message_id)
        VALUES (new.content, new.sender_name, new.chat_id, new.timestamp, new.id);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
        INSERT INTO messages_fts (content, sender_name, chat_id, timestamp, message_id)
        VALUES (new.content, new.sender_name, new.chat_id, new.timestamp, new.id);
      END;
    `);
    ftsAvailable = true;
  } catch (err) {
    log.warn({ context: 'store', err: (err as Error).message }, 'FTS5 unavailable, search will use LIKE fallback');
    ftsAvailable = false;
  }
}

let ftsAvailable = false;
export function hasFts(): boolean { return ftsAvailable; }

/** Shared connection for feature modules that own their own tables. */
export function getDb(): Database.Database { return db; }

export const SKILL_NAME_RE = /^[a-zA-Z0-9_-]{1,100}$/;

// --- Messages ---

export function saveMessage(msg: IncomingMessage): void {
  const existing = db.prepare(`SELECT seq FROM messages WHERE id = ?`).get(msg.id) as { seq: number } | undefined;
  if (existing) {
    // Replayed from the inbox after a crash: keep its original sequence.
    db.prepare(`UPDATE messages SET content = ? WHERE id = ?`).run(msg.text ?? '', msg.id);
    return;
  }
  const seq = Number(db.prepare(`INSERT INTO message_seq DEFAULT VALUES`).run().lastInsertRowid);
  db.prepare(
    `INSERT INTO messages (id, chat_id, sender_id, sender_name, content, timestamp, seq)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(msg.id, msg.chatId, msg.senderId, msg.senderName, msg.text ?? '', msg.timestamp, seq);
}

export function saveOutgoing(chatId: string, text: string, timestamp: number): void {
  const id = `out_${timestamp}_${Math.random().toString(36).slice(2, 8)}`;
  saveMessage({ id, chatId, senderId: 'assistant', senderName: 'assistant', text, timestamp });
}

interface StoredMessage {
  rowId: number;
  sender_name: string;
  content: string;
  timestamp: number;
}

// `rowId` is the monotonic message_seq value, not SQLite's reusable rowid.
// Assistant output is left out: the SDK session already contains it, and
// replaying it as a user-role message corrupts the next prompt.
const MESSAGE_ROWS = `SELECT seq as rowId, sender_name, content, timestamp FROM messages
  WHERE chat_id = ? AND COALESCE(sender_id, '') != 'assistant'`;

// Startup/history variant: return the oldest rows in the window so a large
// backlog drains in order instead of skipping its beginning.
export function getMessagesSinceAsc(chatId: string, since: number, limit = 50): StoredMessage[] {
  return db.prepare(`${MESSAGE_ROWS} AND timestamp >= ? ORDER BY seq ASC LIMIT ?`).all(chatId, since, limit) as StoredMessage[];
}

export function getMessagesSince(chatId: string, since: number, limit = 50): StoredMessage[] {
  return db.prepare(`${MESSAGE_ROWS} AND timestamp > ? ORDER BY seq DESC LIMIT ?`).all(chatId, since, limit) as StoredMessage[];
}

// Returns the *oldest* unseen rows first so a burst larger than `limit` is
// drained in order instead of jumping the cursor over the middle of the burst.
export function getMessagesAfterRow(chatId: string, rowId: number, limit = 50): StoredMessage[] {
  return db.prepare(`${MESSAGE_ROWS} AND seq > ? ORDER BY seq ASC LIMIT ?`).all(chatId, rowId, limit) as StoredMessage[];
}

// Full-text search across stored messages. Uses FTS5 if available, falls back
// to a simple LIKE scan. Returns most recent first.
export function searchMessages(
  query: string,
  opts: { chatId?: string; since?: number; limit?: number } = {},
): Array<{ sender_name: string; content: string; timestamp: number; chat_id: string }> {
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 200);
  const since = opts.since ?? 0;

  if (ftsAvailable) {
    // FTS5 MATCH — split into words, quote each term, and AND them together.
    // This avoids MATCH syntax errors while giving predictable "all words"
    // semantics (an exact phrase query would be surprising for multi-word
    // searches and differs from the LIKE fallback).
    const terms = query.replace(/["']/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 20);
    if (terms.length === 0) return [];
    const matchExpr = terms.map(t => `"${t}"`).join(' AND ');
    const where: string[] = [`messages_fts MATCH ?`];
    const vals: unknown[] = [matchExpr];
    if (opts.chatId) { where.push(`chat_id = ?`); vals.push(opts.chatId); }
    if (since > 0) { where.push(`timestamp > ?`); vals.push(since); }
    try {
      return db.prepare(
        `SELECT content, sender_name, chat_id, timestamp FROM messages_fts
         WHERE ${where.join(' AND ')} ORDER BY timestamp DESC LIMIT ?`
      ).all(...vals, limit) as Array<{ sender_name: string; content: string; timestamp: number; chat_id: string }>;
    } catch {
      // Fall through to LIKE on malformed queries.
    }
  }

  const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 20);
  if (terms.length === 0) return [];
  const where: string[] = terms.map(() => `content LIKE ? ESCAPE '\\'`);
  const vals: unknown[] = terms.map(t => `%${t.replace(/[%_\\]/g, '\\$&')}%`);
  if (opts.chatId) { where.push(`chat_id = ?`); vals.push(opts.chatId); }
  if (since > 0) { where.push(`timestamp > ?`); vals.push(since); }
  return db.prepare(
    `SELECT content, sender_name, chat_id, timestamp FROM messages
     WHERE ${where.join(' AND ')} ORDER BY timestamp DESC LIMIT ?`
  ).all(...vals, limit) as Array<{ sender_name: string; content: string; timestamp: number; chat_id: string }>;
}

// --- Sessions ---

/** The chat's Claude Code session id; after newConversation() a "new:" mark. */
export function getSession(): string | null {
  return getKv('session');
}

export function setSession(sessionId: string): void {
  setKv('session', sessionId);
}

/** The next message starts a new conversation (/reset, another provider). Its own mark, so a run already under way cannot bring the old one back. */
export function newConversation(): void {
  setSession(`new:${randomUUID()}`);
}

/** The conversation Claude Code can continue, or undefined when a new one starts. */
export function resumable(session: string | undefined): string | undefined {
  return session?.startsWith('new:') ? undefined : session || undefined;
}

/** Save a run's new session only if the chat still uses the one it started from (a /reset meanwhile wins). */
export function replaceSession(started: string | undefined, next: string | undefined): void {
  if (next && (getSession() ?? undefined) === started) setSession(next);
}

// --- Schedules ---

export function addSchedule(task: Omit<ScheduledTask, 'id' | 'lastRun' | 'lastError' | 'createdAt'>): number {
  const result = db.prepare(
    `INSERT INTO schedules (chat_id, task, schedule_type, schedule_value, context_mode, next_run, status, recurring, system, system_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    task.chatId, task.task, task.scheduleType, task.scheduleValue,
    task.contextMode, task.nextRun, task.status, task.recurring ? 1 : 0,
    task.system ? 1 : 0, task.systemKey ?? null,
  );
  return Number(result.lastInsertRowid);
}

const SCHEDULE_SELECT = `SELECT id, chat_id as chatId, task,
  schedule_type as scheduleType, schedule_value as scheduleValue,
  context_mode as contextMode, next_run as nextRun, status,
  COALESCE(recurring, 1) as recurring, COALESCE(system, 0) as system,
  system_key as systemKey,
  last_run as lastRun, last_error as lastError, created_at as createdAt
  FROM schedules`;

export function getDueSchedules(now: string): ScheduledTask[] {
  return db.prepare(`${SCHEDULE_SELECT} WHERE next_run <= ? AND status = 'active'`).all(now) as ScheduledTask[];
}

export function getAllSchedules(): ScheduledTask[] {
  return db.prepare(`${SCHEDULE_SELECT} WHERE status != 'completed'`).all() as ScheduledTask[];
}

const SCHEDULE_COLUMNS: Record<string, string> = {
  task: 'task', scheduleType: 'schedule_type', scheduleValue: 'schedule_value',
  contextMode: 'context_mode', nextRun: 'next_run', status: 'status',
  lastRun: 'last_run', lastError: 'last_error',
};

export function updateSchedule(id: number, fields: Partial<ScheduledTask>): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    const col = SCHEDULE_COLUMNS[k];
    if (!col) continue;
    sets.push(`${col} = ?`);
    vals.push(v);
  }
  if (sets.length === 0) return;
  vals.push(id);
  db.prepare(`UPDATE schedules SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
}

export function deleteSchedule(id: number): void {
  db.prepare(`DELETE FROM schedules WHERE id = ?`).run(id);
}

export function getScheduleBySystemKey(systemKey: string): ScheduledTask | undefined {
  return db.prepare(`${SCHEDULE_SELECT} WHERE system_key = ? LIMIT 1`).get(systemKey) as ScheduledTask | undefined;
}

export function getScheduleById(id: number): ScheduledTask | undefined {
  return db.prepare(`${SCHEDULE_SELECT} WHERE id = ? LIMIT 1`).get(id) as ScheduledTask | undefined;
}

// --- Rate Limits ---

export function checkRateLimit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const row = db.prepare(`SELECT count, window_start FROM rate_limits WHERE key = ?`).get(key) as { count: number; window_start: number } | undefined;

  if (!row || now - row.window_start > windowMs) {
    db.prepare(`INSERT OR REPLACE INTO rate_limits (key, count, window_start) VALUES (?, 1, ?)`).run(key, now);
    return true;
  }
  if (row.count >= max) return false;
  db.prepare(`UPDATE rate_limits SET count = count + 1 WHERE key = ?`).run(key);
  return true;
}

// --- Audit ---

export function logAudit(event: string, detail?: string): void {
  // Always redact known secret substrings before persisting. Cheap and defence
  // in depth — callers should still avoid logging credentials on purpose.
  const safeDetail = detail != null ? redactSecrets(detail).slice(0, 2000) : null;
  db.prepare(`INSERT INTO audit_log (event, detail) VALUES (?, ?)`).run(event, safeDetail);
}

export function toSqlTimestamp(value: string): string {
  // audit_log.created_at is stored by SQLite as "YYYY-MM-DD HH:MM:SS" (UTC).
  // Accept ISO timestamps from callers and compare in the same format.
  return value.includes('T') ? value.slice(0, 19).replace('T', ' ') : value;
}

export function listAuditEvents(opts: { event?: string; since?: string; limit?: number } = {}):
  Array<{ id: number; event: string; detail: string | null; created_at: string }> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 500);
  const where: string[] = [];
  const vals: unknown[] = [];
  if (opts.event) { where.push(`event = ?`); vals.push(opts.event); }
  if (opts.since) { where.push(`created_at > ?`); vals.push(toSqlTimestamp(opts.since)); }
  const sql = `SELECT id, event, detail, created_at FROM audit_log
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY id DESC LIMIT ?`;
  return db.prepare(sql).all(...vals, limit) as Array<{ id: number; event: string; detail: string | null; created_at: string }>;
}

/** How often each audit event happened since a time (no row limit). */
export function countAuditEvents(since: string): Map<string, number> {
  const rows = db.prepare(`SELECT event, COUNT(*) AS n FROM audit_log WHERE created_at > ? GROUP BY event`)
    .all(toSqlTimestamp(since)) as Array<{ event: string; n: number }>;
  return new Map(rows.map(r => [r.event, r.n]));
}

// --- Settings ---

export function loadSettings(): CakeSettings {
  const path = join(dataDir, 'settings.json');
  try {
    const raw: unknown = JSON.parse(readFileNoFollow(path).text);
    const { settings, issues } = normalizeSettings(raw);
    if (issues.length > 0) {
      log.warn({ context: 'store', issues }, 'settings.json contained invalid values — repaired');
      // Heal the file so the warning doesn't repeat on every invocation.
      writeAtomic(path, JSON.stringify(settings, null, 2));
    }
    return settings;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') saveSettings(DEFAULT_SETTINGS);
    else if (code === 'ELOOP') log.error({ context: 'store', path }, 'settings.json is a symlink — refusing to read it');
    else log.error({ context: 'store', err: (err as Error).message }, 'settings.json is corrupt — using defaults');
    return { ...DEFAULT_SETTINGS };
  }
}

/** A JSON value kept in KV; null when missing, empty or unreadable. */
export function getKvJson<T>(key: string): T | null {
  const raw = getKv(key);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

export function writeAtomic(filePath: string, data: string, mode = 0o600): void {
  // Use an unpredictable exclusive path. A predictable `.tmp` name lets the
  // agent place a symlink there, causing a later settings/index write to
  // overwrite a file of its choosing.
  const tmp = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, data, { mode, flag: 'wx' });
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function saveSettings(settings: CakeSettings): void {
  const parsed = CakeSettingsSchema.safeParse(settings);
  if (!parsed.success) {
    throw new Error(`Refusing to save invalid settings: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  writeAtomic(join(dataDir, 'settings.json'), JSON.stringify(parsed.data, null, 2));
}

// --- Pruning ---

export function pruneOldData(retentionDays = 30): void {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60_000;
  db.prepare(`DELETE FROM messages WHERE timestamp < ?`).run(cutoff);
  db.prepare(`DELETE FROM audit_log WHERE created_at < datetime('now', ? || ' days')`).run(-retentionDays);
  db.prepare(`DELETE FROM rate_limits WHERE window_start < ?`).run(cutoff);
  // Finished one-shot tasks (reminders, mail routines).
  db.prepare(`DELETE FROM schedules WHERE status = 'completed' AND last_run < ?`).run(new Date(cutoff).toISOString());
  // Keep the sequence table bounded. sqlite_sequence retains the high-water
  // mark, so pruning old rows cannot make ids get reused.
  db.prepare(`DELETE FROM message_seq WHERE id < (SELECT COALESCE(MAX(id), 0) - 1000 FROM message_seq)`).run();
  // Short-lived KV entries: answered invoice prompts, past days' routine counters.
  db.prepare(`DELETE FROM kv WHERE key LIKE 'inv:%' AND value = ''`).run();
  db.prepare(`DELETE FROM kv WHERE key LIKE 'routine:%' AND substr(key, -10) < date('now', '-2 days')`).run();
  // Per-session usage totals and newsletters that stopped coming, then "already told you" markers (values carry the time).
  db.prepare(`DELETE FROM kv WHERE (key LIKE 'usage:session:%' OR key LIKE 'unsub:%')
    AND (CASE WHEN json_valid(value) THEN COALESCE(json_extract(value, '$.at'), 0) ELSE 0 END) < ?`).run(cutoff);
  db.prepare(`DELETE FROM kv WHERE (key LIKE 'ratelimit:notified:%' OR key LIKE 'budget:notified:%' OR key LIKE 'watch:cal:%' OR key LIKE 'followup:%') AND CAST(value AS INTEGER) < ?`).run(cutoff);
  // /usage looks back a week; keep three months for the record.
  db.prepare(`DELETE FROM usage_log WHERE ts < ?`).run(Date.now() - 90 * 86_400_000);
  // Sent, discarded or expired draft and invite cards (they hold whole mails).
  db.prepare(`DELETE FROM cards WHERE created_at < ? AND status NOT IN ('open', 'editing')`).run(cutoff);
  db.prepare(`DELETE FROM cards WHERE created_at < ?`).run(Date.now() - 90 * 86_400_000);
  // Notified mail (subjects and summaries) behind the digest and the 👍/👎 buttons.
  db.prepare(`DELETE FROM watch_items WHERE created_at < ?`).run(Date.now() - 90 * 86_400_000);
  db.prepare(`DELETE FROM tasks WHERE status = 'done' AND done_at < ?`).run(Date.now() - 90 * 86_400_000);
}

export function countActiveSchedules(): number {
  const row = db.prepare(`SELECT COUNT(*) as count FROM schedules WHERE status = 'active'`).get() as { count: number };
  return row.count;
}

// --- Skills ---

// `sha` and `ref` pin the commit the skill body was fetched at, so the
// content can't silently change under us between installs. `summary` is the
// first non-empty line of the skill body, used for the lazy-loaded skill
// index injected into every prompt.
interface SkillMeta {
  owner: string;
  repo: string;
  skill: string;
  installedAt: string;
  sha?: string;
  ref?: string;
  summary?: string;
}

export function loadSkillIndex(): Record<string, SkillMeta> {
  const path = join(dataDir, 'skills', 'index.json');
  try {
    const raw: unknown = JSON.parse(readFileNoFollow(path).text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, SkillMeta> = Object.create(null) as Record<string, SkillMeta>;
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!SKILL_NAME_RE.test(name)) continue;
      if (['__proto__', 'prototype', 'constructor'].includes(name)) continue;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const meta = value as Record<string, unknown>;
      if (typeof meta.owner !== 'string' || typeof meta.repo !== 'string' ||
          typeof meta.skill !== 'string' || typeof meta.installedAt !== 'string') continue;
      out[name] = {
        owner: meta.owner,
        repo: meta.repo,
        skill: meta.skill,
        installedAt: meta.installedAt,
        ...(typeof meta.sha === 'string' ? { sha: meta.sha } : {}),
        ...(typeof meta.ref === 'string' ? { ref: meta.ref } : {}),
        ...(typeof meta.summary === 'string' ? { summary: meta.summary } : {}),
      };
    }
    return out;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') log.error({ context: 'store', path }, 'skills/index.json is a symlink — refusing to read it');
    else if (code !== 'ENOENT') log.error({ context: 'store', err: (err as Error).message }, 'skills/index.json is corrupt — treating as empty');
    return {};
  }
}

export function saveSkillIndex(index: Record<string, SkillMeta>): void {
  const dir = join(dataDir, 'skills');
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, 'index.json'), JSON.stringify(index, null, 2));
}

// Lazy-loaded skill index — returns only a one-line summary per skill so the
// whole catalogue fits in a few hundred tokens. The agent calls `read_skill`
// to fetch a full body on demand.
export function loadSkillSummaries(): string {
  const dir = join(dataDir, 'skills');
  if (!existsSync(dir)) return '';
  const index = loadSkillIndex();
  const names = Object.keys(index);
  if (names.length === 0) return '';
  const lines = names.map(name => {
    const meta = index[name]!;
    const summary = (meta.summary?.trim() || '(no description)').replace(/[\r\n]+/g, ' ');
    return `- ${name} — ${summary.slice(0, 140)}`;
  });
  return `Installed skills (call read_skill(name) for full body):\n${lines.join('\n')}`;
}

export function readSkill(name: string): string | null {
  if (!SKILL_NAME_RE.test(name)) return null;
  const skillsDir = resolveSkillsDir();
  const mdPath = join(skillsDir, `${name}.md`);
  const real = canonicalPath(mdPath);
  // A symlink inside skills/ must not turn read_skill into an arbitrary-file
  // reader (and host-side edits are possible even if the agent cannot write).
  // The read itself follows no link either, should the path be swapped after
  // canonicalPath ran.
  if (!isPathInside(skillsDir, real)) return null;
  try {
    return readBytesNoFollow(real, MAX_SKILL_BYTES).data.toString('utf-8');
  } catch {
    return null;
  }
}

function resolveSkillsDir(): string {
  return canonicalPath(join(dataDir, 'skills'));
}

// --- Key-Value ---

export function getKv(key: string): string | null {
  const row = db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setKv(key: string, value: string): void {
  db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)`).run(key, value);
}

export function deleteKv(key: string): void {
  db.prepare(`DELETE FROM kv WHERE key = ?`).run(key);
}

// --- Audit Helpers ---

export function hasRecentAuditEvent(event: string, sinceMs: number): boolean {
  // created_at is SQLite's "YYYY-MM-DD HH:MM:SS" (UTC, whole seconds): compare
  // in that format, with >= so an event in the cutoff second still counts.
  const cutoff = toSqlTimestamp(new Date(Date.now() - sinceMs).toISOString());
  const row = db.prepare(`SELECT 1 FROM audit_log WHERE event = ? AND created_at >= ? LIMIT 1`).get(event, cutoff);
  return !!row;
}

export function closeDb(): void {
  db?.close();
}
