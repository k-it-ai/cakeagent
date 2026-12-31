import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { initDb, closeDb, getKv, setKv } from '../src/store.js';
import { initVault, initVaultWithKey, vaultGet, vaultSet, reencryptVault } from '../src/vault.js';
import { checkDue, checkSubset, backupExcludes, runBackup } from '../src/backup.js';
import { parseSnapshots, locateRestored, cleanupPreRestore, listSnapshots, restoreBackup, shareTree, takeRestoreNote } from '../src/restore.js';

test('backup check: each one reads the next twelfth, a failed one again', () => {
  const last = (subset: string, ok = true) => ({ at: '', ok, subset });
  assert.equal(checkSubset(null), '1/12');
  assert.equal(checkSubset(last('1/12')), '2/12');
  assert.equal(checkSubset(last('12/12')), '1/12');
  assert.equal(checkSubset(last('7/12', false)), '7/12');
});

test('backup check: due monthly after a good backup, retried daily after a failure', () => {
  const now = new Date(2026, 5, 10, 5, 0);
  const ok = { at: now.toISOString(), ok: true };
  assert.equal(checkDue(now, null, null), false, 'no backup yet');
  assert.equal(checkDue(now, null, { ...ok, ok: false }), false, 'only failed backups');
  assert.equal(checkDue(now, null, ok), true);
  assert.equal(checkDue(new Date(2026, 5, 10, 3, 30), null, ok), false, 'not during the backup hour');
  const day = 86400_000;
  assert.equal(checkDue(now, { at: new Date(now.getTime() - 10 * day).toISOString(), ok: true, subset: '6/12' }, ok), false);
  assert.equal(checkDue(now, { at: new Date(now.getTime() - 31 * day).toISOString(), ok: true, subset: '5/12' }, ok), true);
  assert.equal(checkDue(now, { at: new Date(now.getTime() - 2 * day).toISOString(), ok: false, subset: '6/12' }, ok), true);
  assert.equal(checkDue(now, { at: new Date(now.getTime() - 3600_000).toISOString(), ok: false, subset: '6/12' }, ok), false);
});

test('backup: restore work areas are never backed up', () => {
  const ex = backupExcludes('/opt/cakeagent', '/opt/cakeagent/data');
  assert.ok(ex.includes('data/.restore'));
  assert.ok(ex.includes('data/.pre-restore'));
});

test('restore: snapshot list parsing ignores junk', () => {
  const id = 'a'.repeat(64);
  const out = parseSnapshots(JSON.stringify([
    { id, time: '2026-02-01T03:00:00Z', hostname: 'srv', paths: ['/opt/cakeagent/data', 7] },
    { id: '../../etc', time: '2026-01-01T00:00:00Z' },
    { id: 'b'.repeat(64), time: '2026-01-01T03:00:00Z' },
    null,
  ]));
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 'b'.repeat(64), 'sorted oldest first');
  assert.deepEqual(out[1].paths, ['/opt/cakeagent/data']);
  assert.deepEqual(parseSnapshots('not json'), []);
  assert.deepEqual(parseSnapshots('{"id":1}'), []);
});

test('restore: finds restored folders in both restic layouts', () => {
  const t = mkdtempSync(join(tmpdir(), 'cakeagent-loc-'));
  try {
    mkdirSync(join(t, 'data'));
    assert.equal(locateRestored(t, '/opt/cakeagent/data'), join(t, 'data'));
    mkdirSync(join(t, 'srv', 'x', 'workspace'), { recursive: true });
    assert.equal(locateRestored(t, '/srv/x/workspace'), join(t, 'srv', 'x', 'workspace'));
    assert.equal(locateRestored(t, '/nothing/here'), null);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('restore: old state is dropped after a week', () => {
  const t = mkdtempSync(join(tmpdir(), 'cakeagent-pre-'));
  try {
    mkdirSync(join(t, '.pre-restore'));
    cleanupPreRestore(t);
    assert.ok(existsSync(join(t, '.pre-restore')));
    const old = (Date.now() - 8 * 86400_000) / 1000;
    utimesSync(join(t, '.pre-restore'), old, old);
    cleanupPreRestore(t);
    assert.ok(!existsSync(join(t, '.pre-restore')));
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('vault: rows move to a new key; a wrong key changes nothing', () => {
  const t = mkdtempSync(join(tmpdir(), 'cakeagent-rk-'));
  try {
    const oldKey = randomBytes(32);
    initDb(t);
    initVaultWithKey(oldKey);
    vaultSet('secret.x', 'secret', 'hunter2');
    closeDb();
    const newKey = randomBytes(32);
    initDb(join(t, 'b'));
    initVaultWithKey(newKey);
    const db = new Database(join(t, 'store.db'));
    assert.throws(() => reencryptVault(db, randomBytes(32)));
    assert.equal(reencryptVault(db, oldKey), 1);
    db.close();
    closeDb();
    initDb(t);
    initVaultWithKey(newKey);
    assert.equal(vaultGet('secret.x')?.value, 'hunter2');
    closeDb();
  } finally { rmSync(t, { recursive: true, force: true }); }
});

let hasRestic = true;
try { execFileSync('restic', ['version'], { stdio: 'ignore' }); } catch { hasRestic = false; }

test('restore: full round trip onto a new server', { skip: !hasRestic && 'restic not installed' }, async () => {
  const t = mkdtempSync(join(tmpdir(), 'cakeagent-rt-'));
  const saved = { repo: process.env.BACKUP_REPO, pw: process.env.RESTIC_PASSWORD, cred: process.env.CREDENTIALS_DIRECTORY };
  delete process.env.CREDENTIALS_DIRECTORY;
  process.env.BACKUP_REPO = join(t, 'repo');
  process.env.RESTIC_PASSWORD = 'correct horse battery staple';
  try {
    // Server 1: some memory, a workspace file, a vault secret; back it up.
    const root1 = join(t, 'one'); const data1 = join(root1, 'data');
    mkdirSync(join(data1, 'memory'), { recursive: true });
    mkdirSync(join(root1, 'workspace'), { recursive: true });
    writeFileSync(join(data1, 'memory', 'profile.md'), 'likes tea');
    writeFileSync(join(root1, 'workspace', 'CLAUDE.md'), 'old instructions');
    writeFileSync(join(root1, 'workspace', 'notes.md'), 'from server one');
    initDb(data1);
    assert.ok(initVault(data1));
    vaultSet('address.home', 'address', 'Main St 1');
    setKv('config:RCLONE_REMOTE', 'old-remote');
    setKv('model:provider', 'openrouter');
    const b = await runBackup(root1, data1);
    assert.ok(b.ok, b.error);
    closeDb();

    // Server 2: fresh install with its own key, then restore.
    const root2 = join(t, 'two'); const data2 = join(root2, 'data');
    mkdirSync(join(data2, 'memory'), { recursive: true });
    mkdirSync(join(data2, 'rclone'), { recursive: true });
    mkdirSync(join(root2, 'workspace'), { recursive: true });
    writeFileSync(join(data2, 'memory', 'profile.md'), 'empty');
    writeFileSync(join(data2, 'rclone', 'rclone.conf'), 'current login');
    writeFileSync(join(root2, 'workspace', 'CLAUDE.md'), 'new instructions');
    initDb(data2);
    assert.ok(initVault(data2));
    setKv('config:RCLONE_REMOTE', 'cloud');
    setKv('tg_offset', '4242');
    const snaps = await listSnapshots(root2, data2);
    assert.equal(snaps.length, 1);
    // Left by an earlier restore.
    mkdirSync(join(data2, '.pre-restore', 'data'), { recursive: true });
    writeFileSync(join(data2, '.pre-restore', 'data', 'stale'), 'x');
    let told = false; let exited = false;
    const err = await restoreBackup(root2, data2, snaps[0], async () => { told = true; }, () => { exited = true; });
    assert.equal(err, '');
    assert.ok(told && exited);

    assert.equal(readFileSync(join(data2, 'memory', 'profile.md'), 'utf-8'), 'likes tea');
    assert.equal(readFileSync(join(data2, '.pre-restore', 'data', 'memory', 'profile.md'), 'utf-8'), 'empty');
    assert.equal(readFileSync(join(data2, 'rclone', 'rclone.conf'), 'utf-8'), 'current login', 'drive login kept');
    assert.equal(readFileSync(join(root2, 'workspace', 'CLAUDE.md'), 'utf-8'), 'new instructions', 'shipped instructions kept');
    assert.equal(readFileSync(join(root2, 'workspace', 'notes.md'), 'utf-8'), 'from server one');
    assert.ok(!existsSync(join(data2, '.restore')) && !existsSync(join(data2, '.pre-restore', 'data', 'stale')));

    initDb(data2);
    assert.ok(initVault(data2));
    assert.equal(vaultGet('address.home')?.value, 'Main St 1', 'vault readable with the new key');
    assert.equal(getKv('config:RCLONE_REMOTE'), 'cloud');
    assert.equal(getKv('model:provider'), '', 'a backup does not switch to a provider that costs money');
    assert.equal(getKv('tg_offset'), '4242');
    assert.match(takeRestoreNote() ?? '', /Restored the backup/);
    assert.equal(takeRestoreNote(), null, 'note sent once');
    closeDb();
  } finally {
    if (saved.repo === undefined) delete process.env.BACKUP_REPO; else process.env.BACKUP_REPO = saved.repo;
    if (saved.pw === undefined) delete process.env.RESTIC_PASSWORD; else process.env.RESTIC_PASSWORD = saved.pw;
    if (saved.cred !== undefined) process.env.CREDENTIALS_DIRECTORY = saved.cred;
    rmSync(t, { recursive: true, force: true });
  }
});

test('restore: the shared workspace gets group access, symlinks untouched', () => {
  const t = mkdtempSync(join(tmpdir(), 'cakeagent-share-'));
  try {
    mkdirSync(join(t, 'g', 'sub'), { recursive: true, mode: 0o700 });
    writeFileSync(join(t, 'g', 'sub', 'f.txt'), 'x', { mode: 0o600 });
    writeFileSync(join(t, 'g', 'run.sh'), 'x', { mode: 0o700 });
    writeFileSync(join(t, 'outside'), 'x', { mode: 0o600 });
    symlinkSync(join(t, 'outside'), join(t, 'g', 'link'));
    shareTree(join(t, 'g'));
    const mode = (p: string) => statSync(p).mode & 0o7777;
    assert.equal(mode(join(t, 'g', 'sub')), 0o2770);
    assert.equal(mode(join(t, 'g', 'sub', 'f.txt')), 0o660);
    assert.equal(mode(join(t, 'g', 'run.sh')), 0o770);
    assert.equal(mode(join(t, 'outside')), 0o600, 'link target unchanged');
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test('vault: no fresh key over existing entries; a wrong key is refused', () => {
  const t = mkdtempSync(join(tmpdir(), 'cakeagent-vk-'));
  const savedCred = process.env.CREDENTIALS_DIRECTORY;
  try {
    delete process.env.CREDENTIALS_DIRECTORY;
    initDb(t);
    assert.ok(initVault(t));
    vaultSet('secret.mail_password', 'secret', 'pw1');
    closeDb();
    // The credential did not load and the dev key is gone: refuse, create nothing
    rmSync(join(t, 'vault.key'));
    initDb(t);
    assert.equal(initVault(t), false);
    assert.ok(!existsSync(join(t, 'vault.key')));
    // A credential that is not this vault's key
    const cred = join(t, 'cred');
    mkdirSync(cred);
    writeFileSync(join(cred, 'cakeagent-vault'), randomBytes(32));
    process.env.CREDENTIALS_DIRECTORY = cred;
    assert.equal(initVault(t), false);
    closeDb();
  } finally {
    if (savedCred === undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY = savedCred;
    rmSync(t, { recursive: true, force: true });
  }
});
