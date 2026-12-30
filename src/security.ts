import { chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { agentUser } from './privsep.js';

// Returns a human-readable reason when an IPv4 address is not safe to fetch.
// Exported through isPublicIpAddress for DNS-resolution checks.
function ipv4DenyReason(host: string): string | null {
  const octets = host.split('.').map(n => parseInt(n, 10));
  const [a, b, c] = octets;
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return 'invalid IPv4 address';
  }
  if (a === 0) return 'reserved IPv4 (0/8)';
  if (a === 10) return 'private IPv4 (10/8)';
  if (a === 127) return 'loopback IPv4';
  if (a === 169 && b === 254) return 'link-local / cloud metadata';
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return 'private IPv4 (172.16/12)';
  if (a === 192 && b === 168) return 'private IPv4 (192.168/16)';
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return 'CGNAT range';
  if (a! >= 224) return 'multicast/reserved IPv4';
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'reserved IPv4';
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return 'reserved IPv4';
  if (a === 203 && b === 0 && c === 113) return 'reserved IPv4';
  if (a === 192 && b === 88 && c === 99) return 'reserved IPv4';
  return null;
}

// True for globally routable IPs. Used after DNS resolution too: checking only
// the URL literal lets a public hostname resolve to 127.0.0.1 / RFC1918.
export function isPublicIpAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return ipv4DenyReason(address) === null;
  if (version !== 6) return false;
  const lower = address.toLowerCase();
  // Loopback, unspecified, IPv4-mapped/compatible, ULA, link-local, and
  // multicast ranges. IPv6 literal URLs are already rejected separately.
  // Anything in 0::/16 (also written out: 0:0:0:0:0:ffff:7f00:1).
  if (lower.startsWith('::') || /^0{1,4}:/.test(lower)) return false;
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return false;
  if (/^fe[89a-f][0-9a-f]:/.test(lower)) return false; // link-local + old site-local
  if (/^ff[0-9a-f]{2}:/.test(lower)) return false;
  if (/^2001:db8:/.test(lower)) return false;
  // 6to4 and Teredo encode an IPv4 destination; they are not ordinary globally
  // routable unicast addresses and can reach private IPv4 space.
  if (/^2002:/.test(lower) || /^2001:0{0,4}:/.test(lower) || /^64:ff9b:/.test(lower)) return false;
  return true;
}

// Reject URLs targeting private / loopback / link-local / cloud-metadata
// endpoints so prompt-injected inputs can't turn our fetch() calls into an
// SSRF vector against the host. Only HTTPS is permitted for outbound content.
export function isSafeOutboundUrl(urlStr: string): { ok: true } | { ok: false; reason: string } {
  let u: URL;
  try { u = new URL(urlStr); } catch { return { ok: false, reason: 'invalid URL' }; }
  if (u.protocol !== 'https:') return { ok: false, reason: 'only https:// is permitted' };
  if (u.username || u.password) return { ok: false, reason: 'URLs with credentials are not allowed' };

  // A trailing dot is a valid absolute-DNS spelling of the same host
  // (`localhost.`). Normalize before the hostname checks.
  const host = u.hostname.toLowerCase().replace(/\.$/, '');

  // Reject bare IPs and internal hostnames.
  const ipv4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (ipv4) {
    const reason = ipv4DenyReason(host);
    if (reason) return { ok: false, reason };
  }
  if (
    host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal' || host === 'instance-data' ||
    host === 'internal' || host === 'metadata' ||
    host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.localdomain') ||
    host.endsWith('.lan') || host.endsWith('.home') || host.endsWith('.corp')
  ) {
    return { ok: false, reason: 'internal hostname' };
  }
  if (host.includes(':')) return { ok: false, reason: 'IPv6 literal — not allowed' };
  if (!host) return { ok: false, reason: 'missing hostname' };
  return { ok: true };
}

export function isPathInside(parent: string, child: string): boolean {
  const p = resolve(parent);
  const c = resolve(child);
  return c === p || c.startsWith(p + sep);
}

// Resolve symlinks for an existing path; for a not-yet-existing target,
// resolve the nearest existing ancestor so symlinked parents are caught even
// when several trailing directories do not exist yet.
export function canonicalPath(filePath: string): string {
  const absolute = resolve(filePath);
  // Longer than PATH_MAX: no syscall can open it, and walking it is slow.
  if (absolute.length >= 4096) return absolute;
  let current = absolute;
  const missing: string[] = [];

  while (true) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Page text for the agent: scripts, styles, comments and tags removed, common
 * entities decoded once. One pass that never looks at a stretch twice: a page
 * full of "<" would otherwise keep the bot busy until the watchdog ends it.
 */
export function htmlToText(html: string): string {
  const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', amp: '&' };
  const parts: string[] = [];
  const unclosed = new Set<string>();   // what has no end further on: searched for once
  /** Where the comment, script or style that starts at `lt` ends, or -1. */
  const blockEnd = (lt: number, tagEnd: number): number => {
    const kind = /^<(?:!--|(?:script|style)\b)/i.exec(html.slice(lt, lt + 8))?.[0].slice(1).toLowerCase();
    if (!kind || unclosed.has(kind)) return -1;
    let end = -1;
    if (kind === '!--') {
      end = html.indexOf('-->', lt + 4);
      if (end >= 0) return end + 3;
    } else {
      const close = new RegExp(`<\\s*/\\s*${kind}\\b`, 'gi');
      close.lastIndex = tagEnd;
      const at = close.exec(html)?.index ?? -1;
      if (at >= 0) end = html.indexOf('>', at);
      if (end >= 0) return end + 1;
    }
    unclosed.add(kind);
    return -1;
  };
  let from = 0;
  for (let lt = html.indexOf('<'); lt >= 0; lt = html.indexOf('<', from)) {
    const gt = html.indexOf('>', lt);
    if (gt < 0) break;
    const end = blockEnd(lt, gt + 1);
    parts.push(html.slice(from, lt));
    from = end < 0 ? gt + 1 : end;
  }
  parts.push(html.slice(from));
  return parts.join(' ')
    // One pass, so "&amp;lt;" becomes "&lt;", not "<".
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (m, dec, hex, name) => {
      if (name) return named[name.toLowerCase()] ?? m;
      const cp = dec ? Number(dec) : parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/** The JSON in a model's answer: from the first `open` to the last `close`; '' when there is none. */
export function jsonIn(answer: string, open: '[' | '{', close: ']' | '}'): string {
  const a = answer.indexOf(open), b = answer.lastIndexOf(close);
  return a >= 0 && b > a ? answer.slice(a, b + 1) : '';
}

/** One line of text: control characters become spaces, then trimmed and cut. */
export function oneLine(s: string, max: number): string {
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/** The same registrable site, roughly: "mcp.notion.com" and "www.notion.com". */
export function sameSite(a: string, b: string): boolean {
  const site = (h: string) => {
    const l = h.toLowerCase().replace(/\.$/, '').split('.');
    // co.uk, com.au: two short labels are a public ending, so take one more.
    return l.slice(l.length > 2 && l.at(-1)!.length === 2 && l.at(-2)!.length <= 3 ? -3 : -2).join('.');
  };
  return site(a) === site(b);
}

// Characters a Telegram client shows as nothing: control, format, unassigned
// and tag characters, blank letters, variation selectors.
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

/** Text for a card: what would be invisible is written out as ⟨U+…⟩. */
export function visible(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(HIDDEN, (c, at: number, all: string) => {
    if (c === '\n' || c === '\t') return c;
    const before = all.slice(Math.max(0, at - 2), at);
    // Parts of an emoji: the emoji style mark, and the joiner between two.
    if (c === '\uFE0F' && /\p{Emoji}$/u.test(before)) return c;
    if (c === '\u200D' && /(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F)$/u.test(before) &&
      /^\p{Extended_Pictographic}/u.test(all.slice(at + 1, at + 3))) return c;
    return `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;
  });
}

/**
 * A ``` block for a card that shows every character: backticks in the text
 * get a zero-width space in between, so they cannot end the block early.
 */
export const literal = (text: string) => '```\n' + visible(text).replace(/`(?=`)/g, '`\u200B') + '\n```';

/** One line of a card outside such a block; a [text](link) shows its address. */
export const cardLine = (text: string) => visible(text).replace(/`/g, 'ʼ').split('\n').map(l => l.trim()).join(' ').replace(/\]\(/g, ']\u200B(');

/** mcp__<server>__<tool>: a server name never holds "__", a tool name may. */
export function splitMcpName(toolName: string): { server: string; tool: string } {
  const m = /^mcp__(.*?)__([\s\S]*)$/.exec(toolName);
  return { server: m?.[1] ?? '', tool: m?.[2] ?? '' };
}

/** How a card shows one command argument: as typed, quoted when that is not obvious. */
export const shownArg = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg));

// Wrap outside content (mail, web pages, call transcripts, registry data) so
// the model sees where it starts and ends. Markers inside the body are
// defused first: otherwise a page could write "[/UNTRUSTED]" and continue
// with text that looks like it came from us.
export function untrustedBlock(label: string, body: string): string {
  const safeLabel = label.replace(/[[\]\r\n]/g, ' ').slice(0, 80);
  const defused = body.replace(/\[(\s*(?:\/\s*)?)UNTRUSTED/gi, '[$1untrusted-quote');
  return `[UNTRUSTED ${safeLabel}]\n${defused}\n[/UNTRUSTED]`;
}

/**
 * Modes for the folders the agent works in (workspace/, data/tmp,
 * data/downloads) and what the orchestrator puts there. Under the privilege
 * split those trees carry a default ACL for the shared group, but an explicit
 * mode still caps the ACL mask: it has to grant the group too. Without the
 * split everything stays private.
 */
export function sharedMode(kind: 'dir' | 'file' | 'readonly'): number {
  if (!agentUser()) return kind === 'dir' ? 0o700 : 0o600;
  return kind === 'dir' ? 0o2770 : kind === 'file' ? 0o660 : 0o640;
}

export function ensureSharedDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: sharedMode('dir') });
  chmodSync(dir, sharedMode('dir'));
}

/**
 * Write a new file into a folder the agent can also write to (workspace,
 * downloads, tmp): never through a symlinked folder, never over a symlink
 * planted at the name.
 */
export function writeNewFile(path: string, data: string | Uint8Array, mode = 0o600): void {
  const dir = dirname(resolve(path));
  if (canonicalPath(dir) !== dir) throw new Error(`Refusing to write through a symlinked folder: ${dir}`);
  rmSync(path, { force: true });
  writeFileSync(path, data, { mode, flag: 'wx' });
}

/** Put a file into a folder shared with the agent (data/downloads, data/tmp); returns its path. */
export function writeShared(dir: string, name: string, data: string | Uint8Array): string {
  ensureSharedDir(dir);
  const path = join(dir, name);
  writeNewFile(path, data, sharedMode('file'));
  return path;
}

/**
 * Read a file through one open descriptor: a symlink at the path fails with
 * ELOOP, a pipe or device is refused, and size and mode are those of the file
 * actually read, so nothing can be swapped in between a check and the read. A
 * missing file fails with ENOENT.
 */
export function readBytesNoFollow(path: string, max = Infinity): { data: Buffer; mode: number } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error(`${path} is not a regular file`), { code: 'EINVAL' });
    const data = st.size > max ? null : readFileSync(fd);
    // It can grow while it is read: the limit counts for the bytes in hand.
    if (!data || data.length > max) throw new Error(`${path} is too large (max ${max} bytes)`);
    return { data, mode: st.mode };
  } finally {
    closeSync(fd);
  }
}

export function readFileNoFollow(path: string): { text: string; mode: number } {
  const { data, mode } = readBytesNoFollow(path);
  return { text: data.toString('utf-8'), mode };
}

// Follow redirects manually and validate every hop. Checking only the initial
// URL lets a public endpoint (or an attacker-controlled path) redirect the
// agent to 127.0.0.1, RFC1918, or a cloud metadata service.
// DNS rebinding: each hop is resolved once, checked, and the connection goes
// to exactly that address (TLS still verifies the original hostname).
export async function safeFetch(url: string, init: RequestInit = {}, maxRedirects = 5, timeoutMs = 30_000): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safe = isSafeOutboundUrl(current);
    if (!safe.ok) throw new Error(`Outbound URL denied: ${safe.reason}`);

    const host = new URL(current).hostname.toLowerCase().replace(/\.$/, '');
    let addresses: Array<{ address: string }>;
    try {
      addresses = await lookup(host, { all: true, verbatim: true });
    } catch {
      throw new Error(`Could not resolve outbound host: ${host}`);
    }
    const publicAddrs = addresses.filter(a => isPublicIpAddress(a.address));
    if (publicAddrs.length === 0) {
      throw new Error(`Outbound URL denied: ${host} resolves to a private/reserved address`);
    }
    const res = await fetchPinned(current, init, publicAddrs[0]!.address, timeoutMs);

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      // A caller that follows redirects itself (the MCP SDK keeps them on one
      // origin) gets the redirect as it is; every hop it takes comes back here.
      if (init.redirect === 'manual') return res;
      if (init.redirect === 'error') throw new Error(`Redirect from ${current} refused`);
      const location = res.headers.get('location');
      if (!location) throw new Error(`Redirect from ${current} had no Location header`);
      const next = new URL(location, current).toString();
      init = redirectInit(res.status, current, next, init);
      current = next;
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects');
}

/** A response body of at most max bytes; empty if there is none. */
export async function readLimited(res: Response, max: number): Promise<Buffer> {
  const tooLarge = () => new Error(`Response too large (max ${max} bytes)`);
  if (Number(res.headers.get('content-length') ?? '0') > max) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * The request after a redirect, as browsers do it: credentials stay with
 * their origin, and a 303 (or a POST answered with 301/302) goes on as a GET
 * without the body.
 */
export function redirectInit(status: number, from: string, to: string, init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  if (new URL(to).origin !== new URL(from).origin) {
    // Also X-API-Key, x-access-token and the like.
    for (const h of [...headers.keys()]) if (/auth|cookie|key|token|secret/i.test(h)) headers.delete(h);
  }
  const method = (init.method ?? 'GET').toUpperCase();
  const toGet = status === 303 ? method !== 'HEAD' : (status === 301 || status === 302) && method === 'POST';
  return toGet ? { ...init, headers, method: 'GET', body: undefined } : { ...init, headers };
}

/**
 * An undici Agent whose sockets connect only to `ip`, whatever the hostname.
 * undici passes the URL's hostname as `host` to net/tls.connect, so pinning
 * has to happen in `lookup`, which those call to resolve it.
 */
export async function pinnedAgent(ip: string) {
  const { Agent } = await import('undici');
  const family = isIP(ip);
  if (!family) throw new Error('pinnedAgent needs an IP address');
  return new Agent({
    connect: {
      lookup: ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
        if (opts?.all) cb(null, [{ address: ip, family }]);
        else cb(null, ip, family);
      }) as unknown as LookupFunction,
    },
    keepAliveTimeout: 1,
    keepAliveMaxTimeout: 1,
  });
}

async function fetchPinned(url: string, init: RequestInit, ip: string, timeoutMs: number): Promise<Response> {
  const { fetch: undiciFetch } = await import('undici');
  const agent = await pinnedAgent(ip);
  const res = await undiciFetch(url, {
    ...(init as object),
    redirect: 'manual',
    // 0: the caller's own signal (long-lived MCP streams) decides.
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : init.signal,
    dispatcher: agent,
  });
  // Close once the body has been read (or dropped); close() waits for it.
  agent.close().catch(() => {});
  return res as unknown as Response;
}
