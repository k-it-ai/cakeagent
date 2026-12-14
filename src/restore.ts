// Backup setup and restore from the chat. Runs in the orchestrator: the agent
// only asks; restic, the password and the swap never pass through it.
//
// Restore: restic restores a snapshot into data/.restore (closed to the
// agent), the database copy is checked and its vault rows are re-encrypted
// from the backup's key to this server's key, then files are swapped in. The
// replaced files go to data/.pre-restore (kept 7 days) and CakeAgent
// restarts. Kept from the running server: the cloud drive login, the backup
// settings and password, the Telegram position, and each group's CLAUDE.md
// (those ship with the code).

import { execFile } from 'node:child_process';
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, chmodSync } from 'node:fs';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { backupConfigured, claimBackupLock, releaseBackupLock, restic, runBackup } from './backup.js';
import { closeDb, getDb, getKv, logAudit, setKv } from './store.js';
import { configValue, setConfig } from './secrets.js';
import { reencryptVault } from './vault.js';
import { requestApproval } from './approvals.js';
import { log } from './logger.js';
import type { RunState } from './types.js';

export const SNAPSHOT_RE = /^[0-9a-f]{8,64}$/;
const DONE_KEY = 'restore:done';
const PRE_DAYS = 7;
/** Top-level entries of data/ a restore leaves alone. */
const KEEP_DATA = new Set([
  'backup', 'rclone', 'tmp', 'downloads', 'models', 'browser', 'persona', '.restic-cache',
  'vault.key', 'store.db', 'store.db-wal', 'store.db-shm', '.restore', '.pre-restore', '.pre-update',
]);
/** Settings carried over from the running server into the restored database. */
const KEEP_KV = ['tg_offset', 'config:RCLONE_REMOTE', 'config:RCLONE_PROVIDER', 'config:RCLONE_READONLY', 'drive:connected_at', 'drive:reminded_at', 'config:BACKUP_REPO'];
const KEEP_VAULT = ['secret.restic_password'];

export interface Snapshot { id: string; time: string; host: string; paths: string[] }

export function parseSnapshots(json: string): Snapshot[] {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const out: Snapshot[] = [];
  for (const s of raw as Array<Record<string, unknown>>) {
    if (typeof s?.id !== 'string' || !SNAPSHOT_RE.test(s.id) || typeof s.time !== 'string') continue;
    const paths = Array.isArray(s.paths) ? (s.paths as unknown[]).filter((p): p is string => typeof p === 'string') : [];
    out.push({ id: s.id, time: s.time, host: typeof s.hostname === 'string' ? s.hostname.slice(0, 64) : '?', paths });
  }
  return out.sort((a, b) => a.time.localeCompare(b.time));
}

/** Where restic put a snapshot path under the target (0.16 strips the common prefix; keep both forms). */
export function locateRestored(staging: string, snapPath: string): string | null {
  for (const p of [join(staging, basename(snapPath)), join(staging, snapPath)]) {
    try { if (lstatSync(p).isDirectory()) return p; } catch { /* next */ }
  }
  return null;
}

export async function listSnapshots(rootDir: string, dataDir: string, repo?: string): Promise<Snapshot[]> {
  return parseSnapshots(await restic(dataDir, rootDir, ['snapshots', '--json', '--tag', 'cakeagent'], 300_000, repo));
}

function move(src: string, dst: string): void {
  try {
    renameSync(src, dst);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    cpSync(src, dst, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    rmSync(src, { recursive: true, force: true });
  }
}

/** First 32 bytes of a regular file, opened without following symlinks (no check-then-read race). */
function readKey(path: string): Buffer | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return null; }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(32);
    return readSync(fd, buf, 0, 32, 0) === 32 ? buf : null;
  } catch { return null; } finally { closeSync(fd); }
}

/**
 * Prepare the restored database: integrity check, vault re-encryption, carry
 * over this server's connection settings. Throws on any problem; the running
 * server is untouched until this succeeds.
 */
function prepareDatabase(dbPath: string, oldKey: Buffer | null, done: { snapshot: string; time: string }): void {
  const db = new Database(dbPath);
  try {
    const ok = db.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') throw new Error(`The backup's database is damaged (${String(ok).slice(0, 100)}).`);
    if (oldKey) reencryptVault(db, oldKey);
    const cur = getDb();
    const hasKv = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kv'").get();
    if (!hasKv) throw new Error('The backup has no CakeAgent database.');
    const setKvIn = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const k of KEEP_KV) { const v = getKv(k); if (v !== null) setKvIn.run(k, v); }
    const hasVault = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault'").get();
    const curVault = cur.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault'").get();
    if (hasVault && curVault) {
      // Rows are already encrypted with this server's key: copy them as they are.
      const put = db.prepare(`INSERT INTO vault (name, kind, iv, tag, data, updated_at) VALUES (@name, @kind, @iv, @tag, @data, @updated_at)
        ON CONFLICT(name) DO UPDATE SET kind=excluded.kind, iv=excluded.iv, tag=excluded.tag, data=excluded.data, updated_at=excluded.updated_at`);
      for (const n of KEEP_VAULT) {
        const row = cur.prepare('SELECT name, kind, iv, tag, data, updated_at FROM vault WHERE name = ?').get(n);
        if (row) put.run(row);
      }
    }
    setKvIn.run(DONE_KEY, JSON.stringify({ ...done, at: new Date().toISOString() }));
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/**
 * Restore a snapshot. Calls beforeSwap (last chance to message the owner) and
 * then swaps files and exits the process so systemd starts it on the restored
 * data. Returns only on failure, with the reason.
 */
export async function restoreBackup(
  rootDir: string, dataDir: string, snapshot: Snapshot,
  beforeSwap: () => Promise<void>, exit: () => void = () => process.exit(0),
): Promise<string> {
  if (!claimBackupLock()) return 'A backup or check is running; try again when it is done.';
  const staging = join(dataDir, '.restore');
  let swapping = false;
  try {
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { mode: 0o700 });
    await restic(dataDir, rootDir, ['restore', snapshot.id, '--target', staging], 6 * 3600_000);

    let restoredData: string | null = null;
    let restoredGroups: string | null = null;
    for (const p of snapshot.paths) {
      const at = locateRestored(staging, p);
      if (basename(p) === 'groups') restoredGroups = at; else restoredData = at;
    }
    if (!restoredData) return 'The snapshot has no data folder.';
    const dbCopy = join(restoredData, 'backup', 'store.db');
    if (!existsSync(dbCopy) || !lstatSync(dbCopy).isFile()) return 'The snapshot has no database copy.';
    const oldKey = readKey(join(restoredData, 'backup', 'vault.key')) ?? readKey(join(restoredData, 'vault.key'));
    prepareDatabase(dbCopy, oldKey, { snapshot: snapshot.id.slice(0, 8), time: snapshot.time });

    await beforeSwap().catch(() => {});

    // From here on: only renames. The old state goes to .pre-restore.
    swapping = true;
    const pre = join(dataDir, '.pre-restore');
    rmSync(pre, { recursive: true, force: true });
    mkdirSync(join(pre, 'data'), { recursive: true, mode: 0o700 });
    mkdirSync(join(pre, 'groups'), { recursive: true, mode: 0o700 });
    chmodSync(pre, 0o700);

    for (const name of readdirSync(restoredData)) {
      if (KEEP_DATA.has(name)) continue;
      const cur = join(dataDir, name);
      if (existsSync(cur) || isLink(cur)) move(cur, join(pre, 'data', name));
      move(join(restoredData, name), cur);
    }
    const groupsDir = join(rootDir, 'groups');
    if (restoredGroups && existsSync(groupsDir)) {
      for (const g of readdirSync(restoredGroups)) {
        const from = join(restoredGroups, g);
        const cur = join(groupsDir, g);
        if (!lstatSync(from).isDirectory()) continue;
        if (existsSync(join(cur, 'CLAUDE.md'))) {
          rmSync(join(from, 'CLAUDE.md'), { force: true });
          move(join(cur, 'CLAUDE.md'), join(from, 'CLAUDE.md'));
        }
        if (existsSync(cur) || isLink(cur)) move(cur, join(pre, 'groups', g));
        move(from, cur);
        // Privilege split: the agent user reaches group folders through the
        // service group. Restored files keep their backed-up modes, which may be private.
        if (process.env.CAKEAGENT_AGENT_USER) shareTree(cur);
      }
    }
    closeDb();
    for (const f of ['store.db', 'store.db-wal', 'store.db-shm']) {
      if (existsSync(join(dataDir, f))) move(join(dataDir, f), join(pre, 'data', f));
    }
    move(dbCopy, join(dataDir, 'store.db'));
    chmodSync(join(dataDir, 'store.db'), 0o600);
    rmSync(staging, { recursive: true, force: true });
    log.info({ context: 'backup', snapshot: snapshot.id.slice(0, 8) }, 'Restore finished; restarting');
    exit();
    return '';
  } catch (err) {
    log.error({ context: 'backup', err: (err as Error).message, swapping }, 'Restore failed');
    if (swapping) {
      // Half-swapped: restart so nothing keeps running on a mix; the replaced files are in .pre-restore.
      setTimeout(exit, 2000);
      return `stopped half-way (${(err as Error).message}). The replaced files are in data/.pre-restore; I restart now. Try the restore again.`;
    }
    return (err as Error).message;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    releaseBackupLock();
  }
}

/** chmod g+rwX (and g+s on directories) for a tree, never following symlinks. */
export function shareTree(dir: string): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    chmodSync(dir, (st.mode & 0o7777) | 0o2070);
    for (const name of readdirSync(dir)) shareTree(join(dir, name));
  } else if (st.isFile()) {
    chmodSync(dir, (st.mode & 0o7777) | 0o060 | ((st.mode & 0o111) ? 0o010 : 0));
  }
}

function isLink(p: string): boolean {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/** After a restart: the restore note to send (once), if any. */
export function takeRestoreNote(): string | null {
  const raw = getKv(DONE_KEY);
  if (!raw) return null;
  setKv(DONE_KEY, '');
  try {
    const d = JSON.parse(raw) as { snapshot: string; time: string };
    return `♻️ Restored the backup from ${d.time.slice(0, 16).replace('T', ' ')} UTC (snapshot ${d.snapshot}). ` +
      `The previous state is kept for ${PRE_DAYS} days in case you need it.` +
      (process.env.CAKEAGENT_AGENT_USER ? ' Privilege split: run it once more ("turn on the privilege split") so the restored folders get their full permissions back.' : '');
  } catch { return null; }
}

/** Drop data/.pre-restore once it is older than a week. */
export function cleanupPreRestore(dataDir: string, now = Date.now()): void {
  const pre = join(dataDir, '.pre-restore');
  try {
    if (now - statSync(pre).mtimeMs > PRE_DAYS * 86400_000) rmSync(pre, { recursive: true, force: true });
  } catch { /* absent */ }
}

function resticInstalled(): Promise<boolean> {
  return new Promise(res => execFile('restic', ['version'], { timeout: 10_000 }, err => res(!err)));
}

// --- Agent tools -----------------------------------------------------------------

export function backupTools(
  state: RunState, rootDir: string, dataDir: string, chatId: string,
  send: (chatId: string, text: string) => Promise<void>,
): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  const when = (iso: string) => iso.slice(0, 16).replace('T', ' ') + ' UTC';
  return [
    tool(
      'setup_backup',
      'Turn on the encrypted nightly backup to the connected cloud drive (folder cakeagent-backup), ' +
      'or find an existing backup there (new server → offer restore_backup). Main chat only. ' +
      'Needs: connect_drive done, restic installed (server_job "cloudtools"), and the backup password stored with ask_secret "restic_password".',
      {},
      async () => {
        if (state.currentGroupFolder !== 'main') return text('Only available in the main chat.');
        const remoteName = configValue('RCLONE_REMOTE');
        if (!remoteName) return text('Connect a cloud drive first (connect_drive).');
        if (configValue('RCLONE_READONLY') === '1') return text('The connected drive is iCloud Photos, which is read-only. Backups need a writable drive: connect iCloud Drive, Google Drive, Dropbox, OneDrive or Nextcloud instead (connect_drive; only one drive at a time).');
        if (!(await resticInstalled())) return text('restic is not installed. Offer server_job "cloudtools", then call setup_backup again.');
        const pw = configValue('RESTIC_PASSWORD');
        if (!pw) {
          return text('No backup password yet. Ask the owner to create a long random password in their password manager ' +
            '(at least 16 characters) and keep it there: without it, a backup cannot be restored, not even by me on a new server. ' +
            'Then call ask_secret with name "restic_password" and call setup_backup again.');
        }
        if (pw.length < 12) return text('That backup password is too short (under 12 characters). Ask for a longer one: forget_secret "restic_password", then ask_secret again.');
        const repo = configValue('BACKUP_REPO') ?? `rclone:${remoteName}:cakeagent-backup`;
        try {
          await restic(dataDir, rootDir, ['cat', 'config'], 120_000, repo);
        } catch (err) {
          const msg = (err as Error).message;
          if (/wrong password|no key found/i.test(msg)) {
            return text('There is already a backup in that folder, but this password does not open it. ' +
              'Ask the owner for the password they saved for it (forget_secret "restic_password", then ask_secret again).');
          }
          if (!/does not exist|Is there a repository/i.test(msg)) return text(`Could not reach the backup folder: ${msg.slice(0, 300)}`);
          // Nothing there yet: start fresh.
          setConfig('BACKUP_REPO', repo);
          logAudit('backup_setup', `new ${repo}`);
          runBackup(rootDir, dataDir)
            .then(r => send(chatId, r.ok ? `✅ First backup done (snapshot ${r.snapshot ?? '?'}, ${r.seconds}s). From now on every night after 03:00; once a month I test-read it.` : `⚠️ The first backup failed: ${r.error}`))
            .catch(() => {});
          return text('Backup is on. The first backup is running in the background; the result will appear in the chat. ' +
            'Remind the owner to keep the password in their password manager.');
        }
        setConfig('BACKUP_REPO', repo);
        logAudit('backup_setup', `existing ${repo}`);
        let snaps: Snapshot[] = [];
        try { snaps = await listSnapshots(rootDir, dataDir); } catch { /* reported below */ }
        const latest = snaps.at(-1);
        return text(`Found an existing backup with ${snaps.length} snapshot(s)` +
          (latest ? `, latest ${when(latest.time)} from server "${latest.host}"` : '') + '. Nightly backups now go there too. ' +
          'If this is a new server (or the owner lost data), offer restore_backup; otherwise nothing else to do.');
      },
    ),
    tool(
      'restore_backup',
      'Restore CakeAgent from the backup (memory, settings, chats, receipts, saved data; the cloud drive login and backup settings stay). ' +
      'Without snapshot: lists the snapshots to choose from. With snapshot: the owner confirms with a button, then the restore runs ' +
      'in the background and CakeAgent restarts. Main chat only.',
      { snapshot: z.string().regex(SNAPSHOT_RE).optional() },
      async (a) => {
        if (state.currentGroupFolder !== 'main') return text('Only available in the main chat.');
        if (!backupConfigured()) return text('No backup is set up. Use setup_backup first (on a new server: connect_drive, then setup_backup with the old password).');
        let snaps: Snapshot[];
        try { snaps = await listSnapshots(rootDir, dataDir); } catch (err) { return text(`Could not read the backup: ${(err as Error).message.slice(0, 300)}`); }
        if (snaps.length === 0) return text('The backup has no snapshots yet.');
        if (!a.snapshot) {
          const list = snaps.slice(-10).reverse().map(s => `${s.id.slice(0, 8)}  ${when(s.time)}  (${s.host})`).join('\n');
          return text(`Snapshots, newest first:\n${list}\n\nAsk the owner which one (usually the newest), then call restore_backup with its id.`);
        }
        const matches = snaps.filter(s => s.id.startsWith(a.snapshot!));
        if (matches.length !== 1) return text('No single snapshot matches that id. List them again.');
        const snap = matches[0];
        const ok = await requestApproval({
          title: `♻️ Restore the backup from ${when(snap.time)}`,
          detail: 'Replaces memory, settings, chats, receipts and saved data with that backup. The current state is kept for 7 days. CakeAgent restarts.',
          reason: 'Overwrites the current data.',
        }, state);
        if (ok !== 'approved') return text('Not approved. Nothing changed.');
        logAudit('backup_restore', snap.id.slice(0, 8));
        restoreBackup(rootDir, dataDir, snap, () => send(chatId, '♻️ Backup downloaded and checked. Switching over and restarting…'))
          .then(err => { if (err) send(chatId, `⚠️ Restore failed: ${err}`).catch(() => {}); })
          .catch(() => {});
        return text('The restore is running in the background (download first, can take a while). Tell the owner briefly; I restart when done.');
      },
    ),
  ];
}
