// All website logins as a CSV file for another password app, in the columns
// Apple's Passwords app uses. Run by `setup.sh export-logins` (root, from a
// terminal; not in sudoers): the vault key comes in on stdin, the file goes to
// stdout.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, initDb, logAudit } from './store.js';
import { initVaultWithKey, vaultList } from './vault.js';
import { getLogin, listLogins } from './secrets.js';

const cell = (s: string) => (/[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s);

export function loginsCsv(): { csv: string; count: number } {
  const sites = listLogins().map(l => l.site);
  if (sites.length !== vaultList().filter(e => e.name.startsWith('login.')).length) throw new Error('The vault key does not open every stored login.');
  const rows = sites.map(site => getLogin(site)!).map(l => [l.site, `https://${l.site}/`, l.username, l.password, '', l.totp ?? '']);
  return {
    csv: [['Title', 'URL', 'Username', 'Password', 'Notes', 'OTPAuth'], ...rows].map(r => `${r.map(cell).join(',')}\n`).join(''),
    count: rows.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const key = readFileSync(0);
    if (key.length !== 32) throw new Error('No vault key.');
    const dir = resolve(process.env.DATA_DIR || './data');
    if (!existsSync(join(dir, 'store.db'))) throw new Error(`No database in ${dir}.`);   // else an empty one is made
    initDb(dir);
    initVaultWithKey(key);
    const { csv, count } = loginsCsv();
    logAudit('logins_exported', String(count));
    closeDb();
    process.stdout.write(csv);
    console.error(`${count} login${count === 1 ? '' : 's'} exported.`);
  } catch (err) {
    console.error(`Nothing exported: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
