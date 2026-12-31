// Two-factor codes (TOTP, RFC 6238): what an authenticator app does, with
// Node's own crypto. A setup key is kept as an otpauth:// address, the form
// password managers import and export.

import { createHmac } from 'node:crypto';

interface Totp { secret: string; algorithm: 'SHA1' | 'SHA256' | 'SHA512'; digits: number; period: number }

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(s: string): Buffer {
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const c of s) {
    value = (value << 5) | BASE32.indexOf(c);
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((value >>> bits) & 0xff); value &= (1 << bits) - 1; }
  }
  return Buffer.from(out);
}

/** A setup key ("jbsw y3dp …") or an otpauth://totp address; null if it is neither. */
export function parseTotp(input: string): Totp | null {
  let key = input.trim();
  const t: Totp = { secret: '', algorithm: 'SHA1', digits: 6, period: 30 };
  if (/^otpauth:/i.test(key)) {
    let u: URL;
    try { u = new URL(key); } catch { return null; }
    if (u.host.toLowerCase() !== 'totp') return null;
    const p = u.searchParams;
    const algorithm = (p.get('algorithm') ?? 'SHA1').toUpperCase().replace('-', '');
    if (algorithm !== 'SHA1' && algorithm !== 'SHA256' && algorithm !== 'SHA512') return null;
    Object.assign(t, { algorithm, digits: Number(p.get('digits') ?? 6), period: Number(p.get('period') ?? 30) });
    if (![6, 7, 8].includes(t.digits) || !Number.isInteger(t.period) || t.period < 15 || t.period > 120) return null;
    key = p.get('secret') ?? '';
  }
  t.secret = key.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  return /^[A-Z2-7]{16,256}$/.test(t.secret) ? t : null;
}

/** The same settings as an address another password manager understands. */
export function totpUri(t: Totp, site: string, username: string): string {
  const extra = (t.algorithm === 'SHA1' ? '' : `&algorithm=${t.algorithm}`) + (t.digits === 6 ? '' : `&digits=${t.digits}`) +
    (t.period === 30 ? '' : `&period=${t.period}`);
  return `otpauth://totp/${encodeURIComponent(site)}:${encodeURIComponent(username)}?secret=${t.secret}&issuer=${encodeURIComponent(site)}${extra}`;
}

/** What the owner types into another app: the key, or the whole address when it has unusual settings. */
export function setupKey(uri: string): string {
  const t = parseTotp(uri);
  return t && t.algorithm === 'SHA1' && t.digits === 6 && t.period === 30 ? t.secret : uri;
}

/** The code valid at `now`, and for how many seconds more. */
export function totpCode(t: Totp, now = Date.now()): { code: string; seconds: number } {
  const time = Math.floor(now / 1000);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / t.period)));
  const mac = createHmac(t.algorithm, decodeBase32(t.secret)).update(counter).digest();
  const at = mac[mac.length - 1]! & 0xf;
  const code = (mac.readUInt32BE(at) & 0x7fffffff) % 10 ** t.digits;
  return { code: String(code).padStart(t.digits, '0'), seconds: t.period - time % t.period };
}
