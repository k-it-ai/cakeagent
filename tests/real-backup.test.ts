// Real restic + rclone: back up one server, restore on another with a
// different vault key, and use the drive helpers against a local remote.
// Skipped when restic or rclone is not installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const has = (bin: string) => { try { execFileSync(bin, ['version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !has('restic') || !has('rclone') ? 'restic/rclone not installed' : false;

const base = mkdtempSync(join(tmpdir(), 'cake-real-backup-'));
const repo = join(base, 'cloud', 'cakeagent-backup');

function server(name: string) {
  const root = join(base, name);
  const data = join(root, 'data');
  mkdirSync(join(data, 'rclone'), { recursive: true });
  writeFileSync(join(data, 'rclone', 'rclone.conf'), '[local]\ntype = local\n', { mode: 0o600 });
  mkdirSync(join(root, 'workspace'), { recursive: true });
  writeFileSync(join(root, 'workspace', 'CLAUDE.md'), `identity of ${name}\n`);
  const key = randomBytes(32);
  writeFileSync(join(data, 'vault.key'), key, { mode: 0o600 });
  return { root, data, key };
}

test('backup on server A, restore on server B (new vault key), drive copy', { skip }, async () => {
  process.env.BACKUP_REPO = `rclone:local:${repo}`;
  process.env.RESTIC_PASSWORD = 'correct horse battery staple';
  process.env.RCLONE_REMOTE = 'local';
  delete process.env.CREDENTIALS_DIRECTORY;
  const store = await import('../src/store.js');
  const vault = await import('../src/vault.js');
  const { runBackup, runBackupCheck, lastBackup } = await import('../src/backup.js');
  const { listSnapshots, restoreBackup, takeRestoreNote } = await import('../src/restore.js');
  const drive = await import('../src/connectors/drive.js');

  // --- Server A: some state worth keeping.
  const a = server('a');
  store.initDb(a.data);
  vault.initVaultWithKey(a.key);
  vault.vaultSet('secret.github_token', 'secret', 'tok-from-server-a');
  store.setKv('tg_offset', 'A-offset');
  store.setKv('note', 'kept from A');
  mkdirSync(join(a.data, 'memory'), { recursive: true });
  writeFileSync(join(a.data, 'memory', 'profile.md'), '> Who the owner is\n- Likes tea (2026-12-01)\n');
  writeFileSync(join(a.root, 'workspace', 'notes.txt'), 'workspace file from A\n');
  mkdirSync(join(a.data, 'tmp'), { recursive: true });
  writeFileSync(join(a.data, 'tmp', 'scratch.txt'), 'not backed up');

  const b1 = await runBackup(a.root, a.data);
  assert.equal(b1.ok, true, b1.error);
  assert.ok(b1.snapshot);
  assert.equal(lastBackup()?.ok, true);
  assert.equal(existsSync(join(a.data, 'backup', 'vault.key')), false, 'plaintext key copy removed after the backup');
  const check = await runBackupCheck(a.root, a.data);
  assert.equal(check.ok, true, check.error);
  const snaps = await listSnapshots(a.root, a.data);
  assert.equal(snaps.length, 1);

  // A restic that was killed leaves its lock behind: the next run goes on.
  const cut = spawn('restic', ['backup', '--stdin'], {
    stdio: ['pipe', 'ignore', 'ignore'],
    env: { ...process.env, RESTIC_REPOSITORY: repo, RESTIC_CACHE_DIR: join(base, 'cut-cache') },
  });
  while (!readdirSync(join(repo, 'locks')).length) await new Promise(r => setTimeout(r, 50));
  cut.kill('SIGKILL');
  await new Promise(r => cut.on('close', r));
  const second = await runBackupCheck(a.root, a.data);
  assert.equal(second.ok, true, second.error);
  assert.equal(second.subset, '2/12');

  // Drive helpers on the same local remote.
  const up = join(a.data, 'tmp', 'invoice.pdf');
  writeFileSync(up, '%PDF-1.4 test');
  const cloud = join(base, 'cloud-files');
  await drive.driveUpload(a.data, up, `${cloud}/Receipts/2026`);
  const listed = await drive.driveList(a.data, `${cloud}/Receipts/2026`);
  assert.deepEqual(listed.map(f => [f.path, f.size, f.isDir]), [['invoice.pdf', 13, false]]);
  const down = join(a.data, 'downloads', 'main');
  mkdirSync(down, { recursive: true });
  await drive.driveDownload(a.data, `${cloud}/Receipts/2026/invoice.pdf`, down);
  assert.equal(readFileSync(join(down, 'invoice.pdf'), 'utf-8'), '%PDF-1.4 test');
  await assert.rejects(drive.driveList(a.data, `${cloud}/missing`), 'listing a missing folder fails cleanly');
  store.closeDb();

  // --- Server B: fresh install, its own key and Telegram offset.
  const b = server('b');
  store.initDb(b.data);
  vault.initVaultWithKey(b.key);
  store.setKv('tg_offset', 'B-offset');
  let swapped = false;
  const err = await restoreBackup(b.root, b.data, snaps[0]!, async () => {}, () => { swapped = true; });
  assert.equal(err, '');
  assert.ok(swapped);

  store.initDb(b.data);
  vault.initVaultWithKey(b.key);
  assert.equal(vault.vaultGet('secret.github_token')?.value, 'tok-from-server-a', 'vault re-encrypted to B\'s key');
  assert.equal(store.getKv('note'), 'kept from A');
  assert.equal(store.getKv('tg_offset'), 'B-offset', 'this server\'s Telegram offset is kept');
  assert.match(readFileSync(join(b.data, 'memory', 'profile.md'), 'utf-8'), /Likes tea/);
  assert.equal(readFileSync(join(b.root, 'workspace', 'notes.txt'), 'utf-8'), 'workspace file from A\n');
  assert.equal(readFileSync(join(b.root, 'workspace', 'CLAUDE.md'), 'utf-8'), 'identity of b\n', 'identity file is not replaced');
  assert.equal(existsSync(join(b.data, 'tmp', 'scratch.txt')), false, 'tmp is not part of the backup');
  assert.equal(readFileSync(join(b.data, 'vault.key')).equals(b.key), true, 'B keeps its own key');
  assert.ok(existsSync(join(b.data, '.pre-restore')));
  assert.match(takeRestoreNote() ?? '', /restore|snapshot|backup/i);
  store.closeDb();
});
