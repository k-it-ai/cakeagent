// What calendar (CalDAV) and contacts (CardDAV) share: the login, the cached
// client and the line format of .ics and .vcf files.

import { DAVClient } from 'tsdav';
import { configValue } from '../secrets.js';

export type DavKind = 'caldav' | 'carddav';

const setting = (kind: DavKind, name: 'URL' | 'USERNAME' | 'PASSWORD', env = process.env) => configValue(`${kind.toUpperCase()}_${name}`, env) ?? '';

export function davConfigured(kind: DavKind, env = process.env): boolean {
  return !!(setting(kind, 'URL', env) && setting(kind, 'USERNAME', env) && setting(kind, 'PASSWORD', env));
}

export async function davLogin(kind: DavKind, serverUrl: string, username: string, password: string): Promise<DAVClient> {
  const c = new DAVClient({ serverUrl, credentials: { username, password }, authMethod: 'Basic', defaultAccountType: kind });
  await c.login();
  return c;
}

const cached = new Map<DavKind, { client: DAVClient; at: number }>();

/** Drop the cached client after the settings change. */
export function resetDavClient(kind: DavKind): void { cached.delete(kind); }

/** A logged-in client, reused for 30 minutes. */
export async function davClient(kind: DavKind): Promise<DAVClient> {
  const have = cached.get(kind);
  if (have && Date.now() - have.at < 30 * 60_000) return have.client;
  const url = setting(kind, 'URL');
  // Set by hand in .env it was never checked; plain http would show the password to the network.
  if (!/^(?:https:\/\/|http:\/\/(?:127\.0\.0\.1|localhost)[:/])/.test(url)) throw new Error(`${kind.toUpperCase()}_URL must start with https://`);
  const client = await davLogin(kind, url, setting(kind, 'USERNAME'), setting(kind, 'PASSWORD'));
  cached.set(kind, { client, at: Date.now() });
  return client;
}

export interface TextLine { name: string; params: string; value: string; raw: string }

/** Unfold (RFC 5545 §3.1, RFC 6350 §3.2) and split into NAME;PARAMS:VALUE. The value is still escaped. */
export function textLines(text: string): TextLine[] {
  return text.replace(/(?:\r\n|\r|\n)[ \t]/g, '').split(/\r\n|\r|\n/).flatMap(raw => {
    // A quoted parameter may hold a colon (CN="Anna: Office").
    const m = /^([^:;]+)((?:;(?:[^:"]|"[^"]*")*)?):([\s\S]*)$/.exec(raw);
    return m ? [{ name: m[1]!.toUpperCase(), params: m[2]!.slice(1), value: m[3]!, raw }] : [];
  });
}

export function unescapeText(v: string): string {
  return v.replace(/\\([nN,;:\\])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}
