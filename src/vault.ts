// Encrypted storage for personal data the agent learns over time: postal
// addresses, API keys and website logins. AES-256-GCM with a 32-byte key that systemd
// hands to the service ($CREDENTIALS_DIRECTORY/cakeagent-vault, encrypted at
// rest with systemd-creds where available). In development (no systemd) a
// key file in data/ is created instead.
//
// The database and backups only ever contain ciphertext. Entries marked
// `secret` (passwords) are never returned to the agent.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from './store.js';
import { log } from './logger.js';

export const VAULT_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export type VaultKind = 'address' | 'personal' | 'secret';

let key: Buffer | null = null;

/** First 32 bytes of a regular file, opened without following symlinks; null if absent. */
function readKeyFile(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(32);
    return buf.subarray(0, readSync(fd, buf, 0, 32, 0));
  } finally {
    closeSync(fd);
  }
}

const VAULT_TABLE = `CREATE TABLE IF NOT EXISTS vault (
    name TEXT PRIMARY KEY, kind TEXT NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL,
    data BLOB NOT NULL, updated_at INTEGER NOT NULL)`;

export function initVault(dataDir: string): boolean {
  const credDir = process.env.CREDENTIALS_DIRECTORY;
  getDb().exec(VAULT_TABLE);
  const sample = getDb().prepare('SELECT name FROM vault LIMIT 1').get() as { name: string } | undefined;
  try {
    // Read directly instead of checking first, so the file cannot change
    // between the check and the read.
    const fromCred = credDir ? readKeyFile(join(credDir, 'cakeagent-vault')) : null;
    if (fromCred) {
      key = fromCred;
    } else {
      const devKey = join(dataDir, 'vault.key');
      // A new key only for an empty vault: entries without their key means
      // the systemd credential did not load, and a fresh key would hide them.
      if (!sample) {
        try {
          writeFileSync(devKey, randomBytes(32), { mode: 0o600, flag: 'wx' });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
      }
      key = readKeyFile(devKey);
      if (!key) throw new Error('the vault has entries but its key (systemd credential cakeagent-vault) did not load');
      log.warn({ context: 'vault' }, 'No systemd credential; using data/vault.key (development mode)');
    }
    if (key.length !== 32) throw new Error('vault key must be 32 bytes');
    if (sample) {
      try { vaultGet(sample.name); } catch { throw new Error('the vault key does not open the stored entries'); }
    }
  } catch (err) {
    key = null;
    log.error({ context: 'vault', err: (err as Error).message }, 'Vault unavailable');
    return false;
  }
  return true;
}

/** For tests. */
export function initVaultWithKey(k: Buffer): void {
  key = k;
  getDb().exec(VAULT_TABLE);
}

function need(): Buffer {
  if (!key) throw new Error('The vault is not available on this installation.');
  return key;
}

export function vaultSet(name: string, kind: VaultKind, value: string): void {
  if (!VAULT_NAME_RE.test(name)) throw new Error('Invalid name (use lowercase letters, digits, - _ .)');
  if (Buffer.byteLength(value, 'utf-8') > 8192) throw new Error('Value too large');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', need(), iv);
  // Bind the ciphertext to its name and kind so rows cannot be swapped.
  cipher.setAAD(Buffer.from(`${name}\0${kind}`));
  const data = Buffer.concat([cipher.update(value, 'utf-8'), cipher.final()]);
  getDb().prepare(`INSERT INTO vault (name, kind, iv, tag, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET kind=excluded.kind, iv=excluded.iv, tag=excluded.tag, data=excluded.data, updated_at=excluded.updated_at`)
    .run(name, kind, iv, cipher.getAuthTag(), data, Date.now());
}

export function vaultGet(name: string): { kind: VaultKind; value: string } | null {
  const row = getDb().prepare('SELECT kind, iv, tag, data FROM vault WHERE name = ?').get(name) as
    { kind: VaultKind; iv: Buffer; tag: Buffer; data: Buffer } | undefined;
  if (!row) return null;
  const d = createDecipheriv('aes-256-gcm', need(), row.iv);
  d.setAAD(Buffer.from(`${name}\0${row.kind}`));
  d.setAuthTag(row.tag);
  return { kind: row.kind, value: Buffer.concat([d.update(row.data), d.final()]).toString('utf-8') };
}

export function vaultList(): Array<{ name: string; kind: VaultKind; updatedAt: number }> {
  return (getDb().prepare('SELECT name, kind, updated_at AS updatedAt FROM vault ORDER BY name').all()) as
    Array<{ name: string; kind: VaultKind; updatedAt: number }>;
}

export function vaultDelete(name: string): boolean {
  return getDb().prepare('DELETE FROM vault WHERE name = ?').run(name).changes > 0;
}

// --- Addresses ---------------------------------------------------------------

export interface PostalAddress {
  name: string;
  street: string;
  extra?: string;
  postalCode: string;
  city: string;
  country: string; // ISO 3166-1 alpha-2
  phone?: string;
}

const POSTAL: Record<string, RegExp> = {
  DE: /^\d{5}$/, AT: /^\d{4}$/, CH: /^\d{4}$/, FR: /^\d{5}$/, IT: /^\d{5}$/, ES: /^\d{5}$/,
  NL: /^\d{4}\s?[A-Z]{2}$/i, BE: /^\d{4}$/, PL: /^\d{2}-\d{3}$/, US: /^\d{5}(-\d{4})?$/,
  GB: /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i, CA: /^[A-Z]\d[A-Z]\s?\d[A-Z]\d$/i,
};

export function validateAddress(a: PostalAddress): string | null {
  if (!/^[A-Z]{2}$/.test(a.country)) return 'Country must be a two-letter code like DE or US.';
  if (a.name.trim().length < 2) return 'Name is missing.';
  if (!/\d/.test(a.street) && !['GB', 'IE'].includes(a.country)) return 'Street should include a house number.';
  const re = POSTAL[a.country] ?? /^[A-Z0-9 -]{3,10}$/i;
  if (!re.test(a.postalCode.trim())) return `Postal code "${a.postalCode}" does not look valid for ${a.country}.`;
  if (a.city.trim().length < 2) return 'City is missing.';
  if (a.phone && !/^\+?[0-9 ()-]{6,20}$/.test(a.phone)) return 'Phone number looks invalid.';
  return null;
}

/**
 * Restore onto another server: re-encrypt every vault row of a restored
 * database from the backup's key to this server's key. Throws (and changes
 * nothing) if any row does not decrypt with oldKey.
 */
export function reencryptVault(db: import('better-sqlite3').Database, oldKey: Buffer): number {
  if (oldKey.length !== 32) throw new Error('The backup\'s vault key is damaged.');
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault'").get();
  if (!has) return 0;
  const rows = db.prepare('SELECT name, kind, iv, tag, data FROM vault').all() as
    Array<{ name: string; kind: VaultKind; iv: Buffer; tag: Buffer; data: Buffer }>;
  const out = rows.map(r => {
    const aad = Buffer.from(`${r.name}\0${r.kind}`);
    const d = createDecipheriv('aes-256-gcm', oldKey, r.iv);
    d.setAAD(aad);
    d.setAuthTag(r.tag);
    const plain = Buffer.concat([d.update(r.data), d.final()]);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', need(), iv);
    c.setAAD(aad);
    const data = Buffer.concat([c.update(plain), c.final()]);
    plain.fill(0);
    return { name: r.name, iv, tag: c.getAuthTag(), data };
  });
  const upd = db.prepare('UPDATE vault SET iv = ?, tag = ?, data = ? WHERE name = ?');
  db.transaction(() => { for (const r of out) upd.run(r.iv, r.tag, r.data, r.name); })();
  return out.length;
}
