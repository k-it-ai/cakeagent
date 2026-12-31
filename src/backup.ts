// Nightly encrypted backup with restic (repository usually on the rclone
// remote). Runs in the orchestrator only: the agent never sees the password.
//
// What goes in: data/ (minus caches and the live database files) and workspace/,
// plus a consistent SQLite snapshot and the vault key, so a restore on a new
// machine brings back saved addresses too.

import { execFile } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { getDb, getKv, getKvJson, setKv } from './store.js';
import { log } from './logger.js';
import { configValue } from './secrets.js';
import { cardLine } from './security.js';
import { rcloneConfPath } from './connectors/drive.js';

interface BackupStatus {
  at: string; ok: boolean; snapshot?: string; error?: string; seconds?: number;
  /** Files restic could not read; everything else is in the snapshot. */
  skipped?: string[];
}

const LAST_KEY = 'backup:last';
const PRUNE_KEY = 'backup:last_prune';
const BACKUP_HOUR = 3;

export function backupConfigured(env = process.env): boolean {
  return !!(configValue('BACKUP_REPO', env) && configValue('RESTIC_PASSWORD', env));
}

export function lastBackup(): BackupStatus | null {
  return getKvJson<BackupStatus>(LAST_KEY);
}

/** Once a night, after 03:00 local time, unless a run succeeded in the last 20h. */
export function backupDue(now: Date, last: BackupStatus | null): boolean {
  if (now.getHours() < BACKUP_HOUR) return false;
  if (!last) return true;
  const since = now.getTime() - Date.parse(last.at);
  // A failure is retried at the next check-in an hour later, not every 5 min.
  return last.ok ? since > 20 * 3600_000 : since > 3600_000;
}

/** Top-level entries of data/ that are not backed up (the database is, as a copy in data/backup). */
export const NOT_BACKED_UP = [
  'store.db', 'store.db-wal', 'store.db-shm', 'tmp', 'models', '.restic-cache', 'browser', 'persona',
  '.restore', '.pre-restore', '.pre-update',
];

/** The same as paths for restic, relative to the install root. */
export function backupExcludes(rootDir: string, dataDir: string): string[] {
  return NOT_BACKED_UP.map(name => `${relative(rootDir, dataDir) || '.'}/${name}`);
}

function resticEnv(dataDir: string, repo?: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    RESTIC_REPOSITORY: repo ?? configValue('BACKUP_REPO') ?? undefined,
    RESTIC_PASSWORD: configValue('RESTIC_PASSWORD') ?? undefined,
    RESTIC_CACHE_DIR: join(dataDir, '.restic-cache'),
    RCLONE_CONFIG: rcloneConfPath(dataDir),
  };
}

export function restic(dataDir: string, cwd: string, args: string[], timeoutMs = 3600_000, repo?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('restic', args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: resticEnv(dataDir, repo) },
      (err, stdout, stderr) => {
        // 3: a snapshot was made, but some files could not be read (named on stderr).
        if (err?.code === 3 && args[0] === 'backup') resolve(`${stdout}\n${stderr}`);
        else if (err) reject(new Error((stderr || err.message).trim().slice(-400)));
        else resolve(stdout);
      });
  });
}

/** restic found no repository in the folder (as opposed to: could not look, or could not open it). */
export function noRepository(err: unknown): boolean {
  return /does not exist|Is there a repository/i.test((err as Error).message);
}

/**
 * A run that was killed (restart, power cut) leaves its lock behind, and one
 * left by the weekly prune or the test read would refuse every later backup.
 * `unlock` removes only locks whose process is gone or that are over 30 minutes old.
 */
async function dropStaleLocks(rootDir: string, dataDir: string): Promise<void> {
  await restic(dataDir, rootDir, ['unlock'], 120_000)
    .catch(err => log.warn({ context: 'backup', err: (err as Error).message }, 'Could not remove old backup locks'));
}

function vaultKeyPath(dataDir: string): string | null {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir && existsSync(join(dir, 'cakeagent-vault'))) return join(dir, 'cakeagent-vault');
  const dev = join(dataDir, 'vault.key');
  return existsSync(dev) ? dev : null;
}

// One restic operation at a time (backup, check, restore).
let running = false;
export function backupRunning(): boolean { return running; }
export function claimBackupLock(): boolean { if (running) return false; running = true; return true; }
export function releaseBackupLock(): void { running = false; }

function unreadable(out: string): string[] {
  return out.split('\n').filter(l => l.includes('"message_type":"error"')).map(l => {
    try { return String((JSON.parse(l) as { item?: string }).item ?? '?'); } catch { return '?'; }
  });
}
/** For the owner: what a good backup had to leave out. */
export const skippedNote = (s: BackupStatus): string => !s.skipped?.length ? ''
  : `\n⚠️ Not in it, because I could not read ${s.skipped.length === 1 ? 'it' : 'them'}: ${s.skipped.slice(0, 5).map(p => `\`${cardLine(p)}\``).join(', ')}${s.skipped.length > 5 ? ' …' : ''}`;

export async function runBackup(rootDir: string, dataDir: string): Promise<BackupStatus> {
  if (!backupConfigured()) return { at: new Date().toISOString(), ok: false, error: 'Backup is not set up yet. Ask me in the chat to set it up.' };
  if (!claimBackupLock()) return { at: new Date().toISOString(), ok: false, error: 'A backup is already running.' };
  const started = Date.now();
  const staging = join(dataDir, 'backup');
  let status: BackupStatus;
  try {
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    chmodSync(staging, 0o700);
    await getDb().backup(join(staging, 'store.db'));
    chmodSync(join(staging, 'store.db'), 0o600);
    const key = vaultKeyPath(dataDir);
    if (key) {
      copyFileSync(key, join(staging, 'vault.key'));
      chmodSync(join(staging, 'vault.key'), 0o600);
    }

    try {
      await restic(dataDir, rootDir, ['cat', 'config'], 120_000);
      await dropStaleLocks(rootDir, dataDir);
    } catch (err) {
      // Only a missing repository is created; anything else (no network, wrong
      // password) is the message the owner needs.
      if (!noRepository(err)) throw err;
      await restic(dataDir, rootDir, ['init'], 300_000);
      log.info({ context: 'backup' }, 'Initialized backup repository');
    }

    const workspaceDir = join(rootDir, 'workspace');
    const args = ['backup', '--json', '--tag', 'cakeagent'];
    for (const ex of backupExcludes(rootDir, dataDir)) args.push('--exclude', ex);
    args.push('--', relative(rootDir, dataDir) || '.');
    if (existsSync(workspaceDir)) args.push('workspace');
    const out = await restic(dataDir, rootDir, args);
    const summary = out.split('\n').reverse().find(l => l.includes('"message_type":"summary"'));
    const snapshot = summary ? (JSON.parse(summary) as { snapshot_id?: string }).snapshot_id?.slice(0, 8) : undefined;

    const skipped = unreadable(out);
    if (skipped.length) log.warn({ context: 'backup', skipped: skipped.slice(0, 20) }, 'Some files could not be read');

    // Weekly: keep 7 daily, 4 weekly, 6 monthly.
    const lastPrune = Number(getKv(PRUNE_KEY) || 0);
    if (Date.now() - lastPrune > 7 * 86400_000) {
      await restic(dataDir, rootDir, ['forget', '--tag', 'cakeagent', '--keep-daily', '7', '--keep-weekly', '4', '--keep-monthly', '6', '--prune']);
      setKv(PRUNE_KEY, String(Date.now()));
    }
    status = { at: new Date().toISOString(), ok: true, snapshot, seconds: Math.round((Date.now() - started) / 1000), ...(skipped.length ? { skipped: skipped.slice(0, 20) } : {}) };
    log.info({ context: 'backup', snapshot, seconds: status.seconds }, 'Backup finished');
  } catch (err) {
    status = { at: new Date().toISOString(), ok: false, error: (err as Error).message };
    log.error({ context: 'backup', err: status.error }, 'Backup failed');
  } finally {
    // The staged copies are in the snapshot now; do not leave a second
    // plaintext copy of the key lying around.
    rmSync(join(staging, 'vault.key'), { force: true });
    releaseBackupLock();
  }
  setKv(LAST_KEY, JSON.stringify(status));
  return status;
}

// --- Monthly test read --------------------------------------------------------
// A backup nobody has read back is a hope, not a backup. Once a month restic
// verifies the repository structure and reads one twelfth of the stored data
// (the next twelfth each time, so a year covers everything).

export interface CheckStatus { at: string; ok: boolean; subset: string; error?: string; seconds?: number }
const CHECK_KEY = 'backup:last_check';

export function lastCheck(): CheckStatus | null {
  return getKvJson<CheckStatus>(CHECK_KEY);
}

/** The part after the one that was read last: "1/12".."12/12"; a failed one again. */
export function checkSubset(last: CheckStatus | null): string {
  const n = Number(last?.subset.split('/')[0]) || 0;
  return `${last && !last.ok && n ? n : n % 12 + 1}/12`;
}

/** After a successful backup exists: every 30 days, an hour after the backup window; a failure is retried after a day. */
export function checkDue(now: Date, last: CheckStatus | null, backup: BackupStatus | null): boolean {
  if (!backup?.ok) return false;
  if (now.getHours() < BACKUP_HOUR + 1) return false;
  if (!last) return true;
  const since = now.getTime() - Date.parse(last.at);
  return last.ok ? since > 30 * 86400_000 : since > 86400_000;
}

export async function runBackupCheck(rootDir: string, dataDir: string, now = new Date()): Promise<CheckStatus> {
  const subset = checkSubset(lastCheck());
  if (!backupConfigured()) return { at: now.toISOString(), ok: false, subset, error: 'Backup is not set up yet.' };
  if (!claimBackupLock()) return { at: now.toISOString(), ok: false, subset, error: 'A backup is already running.' };
  const started = Date.now();
  let status: CheckStatus;
  try {
    await dropStaleLocks(rootDir, dataDir);
    await restic(dataDir, rootDir, ['check', `--read-data-subset=${subset}`], 6 * 3600_000);
    status = { at: new Date().toISOString(), ok: true, subset, seconds: Math.round((Date.now() - started) / 1000) };
    log.info({ context: 'backup', subset, seconds: status.seconds }, 'Backup check passed');
  } catch (err) {
    status = { at: new Date().toISOString(), ok: false, subset, error: (err as Error).message };
    log.error({ context: 'backup', err: status.error }, 'Backup check failed');
  } finally {
    releaseBackupLock();
  }
  setKv(CHECK_KEY, JSON.stringify(status));
  return status;
}

export function backupReport(): string {
  if (!backupConfigured()) return 'Backup is off. Ask me to set it up (it needs a connected cloud drive).';
  const last = lastBackup();
  const lines = ['Backup: encrypted (restic), nightly after 03:00.'];
  if (running) lines.push('A backup is running right now.');
  if (!last) lines.push('No backup has run yet.');
  else if (last.ok) lines.push(`Last backup: ${last.at.slice(0, 16).replace('T', ' ')} UTC, snapshot ${last.snapshot ?? '?'} (${last.seconds ?? '?'}s).${skippedNote(last)}`);
  else lines.push(`Last attempt failed at ${last.at.slice(0, 16).replace('T', ' ')} UTC: ${last.error}`);
  const check = lastCheck();
  if (check?.ok) lines.push(`Last test read (monthly): ${check.at.slice(0, 10)}, part ${check.subset} of the data, no errors.`);
  else if (check) lines.push(`Last test read FAILED on ${check.at.slice(0, 10)}: ${check.error}`);
  lines.push('`/backup now` runs one right away, `/backup check` test-reads it.');
  return lines.join('\n');
}
