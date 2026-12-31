// Secrets and logins the agent can use without ever seeing them.
//
// Capture: the agent calls ask_secret("vapi_api_key", …). The orchestrator
// then takes the owner's next message out of the normal
// flow: it is never saved to the message log, never sent to the model, and
// deleted from the Telegram chat right away. The value goes straight into
// the encrypted vault; the agent only learns that it is there.
//
// Telegram bot chats are encrypted between your phone and Telegram, not end
// to end, so Telegram's servers see the message briefly. For the cautious,
// `sudo bash /usr/local/lib/cakeagent/setup.sh secret <name>` stores the same thing from a terminal.
//
// Logins: create_login generates a strong password for one website, save_login
// takes the owner's own password for an account they already have (captured the
// same way). The browser can type it (fill_secret) only into a page on that
// website's domain; the password itself never appears in the conversation. An
// account of the owner's own needs their tap for every sign-in (browser.ts).
// A login the bot created can also hold the 2FA setup key; the browser types the
// current code the same way.

import { randomInt } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { vaultDelete, vaultGet, vaultList, vaultSet } from './vault.js';
import { deleteKv, getKv, logAudit, setKv } from './store.js';
import type { RunState } from './types.js';
import { waitForOwner } from './types.js';
import { ownerOkIfTainted, requestApproval } from './approvals.js';
import { cardLine, oneLine } from './security.js';
import { toolText as text } from './types.js';
import { parseTotp, totpCode, totpUri } from './totp.js';

export const SECRET_NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;
const SECRET_PREFIX = 'secret.';
const LOGIN_PREFIX = 'login.';
const CAPTURE_TIMEOUT_MS = 10 * 60_000;

// --- Secrets -----------------------------------------------------------------

export function getSecret(name: string): string | null {
  if (!SECRET_NAME_RE.test(name)) return null;
  try { return vaultGet(SECRET_PREFIX + name)?.value ?? null; } catch { return null; }
}

/** Read a one-time answer and remove it. */
export function takeSecret(name: string): string | null {
  const value = getSecret(name);
  try { vaultDelete(SECRET_PREFIX + name); } catch { /* vault unavailable */ }
  return value;
}

export function setSecret(name: string, value: string): void {
  if (!SECRET_NAME_RE.test(name)) throw new Error('Invalid secret name');
  vaultSet(SECRET_PREFIX + name, 'secret', value);
}

/** Passwords of a connected account: a new one waits here until the connect tool has tried it. */
const TRIED_FIRST = /^(?:mail|caldav|carddav)_password$/;
export const newPassword = (envName: string): string | null =>
  process.env[envName]?.trim() || getSecret(`${envName.toLowerCase()}_new`) || configValue(envName);
export function keepNewPassword(name: string): void {
  const value = takeSecret(`${name}_new`);
  if (value) setSecret(name, value);
}

/**
 * A setting that may come from .env (setup.sh) or from the chat setup:
 * plain values (addresses, hosts) in the KV store, passwords and keys in the
 * vault under the lowercased name (MAIL_PASSWORD → secret "mail_password").
 */
export function configValue(envName: string, env = process.env): string | null {
  const fromEnv = env[envName]?.trim();
  if (fromEnv) return fromEnv;
  let plain: string | null = null;
  try { plain = getKv(CONFIG_PREFIX + envName); } catch { /* store not ready */ }
  if (plain) return plain;
  return getSecret(envName.toLowerCase());
}

const CONFIG_PREFIX = 'config:';

/** Store a non-secret setting from the chat setup ('' clears it). */
export function setConfig(envName: string, value: string): void {
  if (!/^[A-Z][A-Z0-9_]{1,40}$/.test(envName)) throw new Error('Invalid setting name');
  setKv(CONFIG_PREFIX + envName, value);
}

function listSecretNames(): string[] {
  try {
    return vaultList().filter(e => e.name.startsWith(SECRET_PREFIX)).map(e => e.name.slice(SECRET_PREFIX.length));
  } catch { return []; }
}

/** Basic shape check so an obvious mistake (a sentence, a URL) is caught at once. */
export function plausibleSecret(value: string): string | null {
  const v = value.trim();
  if (v.length < 6) return 'That is too short for a key or password.';
  if (v.length > 4000) return 'That is too long.';
  if (/[\r\n]/.test(v)) return 'Send only the key, on one line.';
  return null;
}

interface PendingCapture {
  name: string;
  label: string;
  resolve: (saved: boolean) => void;
  timer: NodeJS.Timeout;
  /** Puts the value into the vault. */
  store?: (value: string) => void;
  /** Hand-off mode: the answer goes to this callback (typed into a page), never stored. */
  answer?: (value: string) => void;
}

const captures = new Map<string, PendingCapture>(); // chatId → pending

interface CaptureNotifier {
  send(chatId: string, text: string): Promise<void>;
  deleteMessage(chatId: string, messageId: number): Promise<boolean>;
  sendFile?(chatId: string, path: string, caption: string): Promise<void>;
}
let notifier: CaptureNotifier | null = null;
export function initSecretCapture(n: CaptureNotifier | null): void { notifier = n; }

// A password sent too late (after the timeout, or while the bot restarts)
// must not become a normal message that the model reads. This mark is 'open'
// while a capture waits, also across a restart; when one ends without the
// owner's doing, it holds the time up to which messages are deleted unread.
const waiting = (chatId: string) => `secret_wait:${chatId}`;
const LATE_MS = 10_000;

/** The bot stopped waiting by itself: say so, before the owner sends the secret after all. */
function stoppedWaiting(chatId: string, why: string, graceMs: number): void {
  setKv(waiting(chatId), String(Date.now() + graceMs));
  notifier?.send(chatId, `⌛ ${why}, so I no longer wait for your password, key or code. *Don't send it now*: it would be a normal message that the AI reads. Ask me again when you are ready.`)
    .catch(() => {});
}

/** At startup: a capture the last process left open is over. */
export function closeLeftCapture(chatId: string): void {
  if (getKv(waiting(chatId)) === 'open') stoppedWaiting(chatId, 'I was restarted', LATE_MS);
}

function sentTooLate(chatId: string, sentAt: number): boolean {
  const until = getKv(waiting(chatId));
  if (!until) return false;
  if (until === 'open' || sentAt <= Number(until)) return true;
  deleteKv(waiting(chatId));
  return false;
}

/** Test helper: whether chatId is waiting for a secret. */
export function captureActive(chatId: string): boolean { return captures.has(chatId); }

type CaptureResult = 'saved' | 'cancelled' | 'timeout';

/** Take the owner's next message in chatId; ends with the run that asked. */
async function awaitCapture(chatId: string, what: Pick<PendingCapture, 'name' | 'label' | 'store' | 'answer'>,
  state: RunState | undefined, timeoutMs: number): Promise<CaptureResult> {
  supersede(chatId);   // another one may have started while the question was sent
  let timedOut = false;
  let entry: PendingCapture | undefined;
  const saved = await waitForOwner(state, new Promise<boolean>(resolve => {
    const timer = setTimeout(() => {
      timedOut = true;
      endOwn(chatId, entry, `${Math.round(timeoutMs / 60_000)} minutes are over`, LATE_MS);
    }, timeoutMs);
    captures.set(chatId, entry = { ...what, resolve, timer });
    setKv(waiting(chatId), 'open');
  }), () => endOwn(chatId, entry));
  return saved ? 'saved' : timedOut ? 'timeout' : 'cancelled';
}

/** Wait for the owner's next message in chatId and store it as a secret. */
export async function requestSecret(chatId: string, name: string, label: string, hint: string, state?: RunState,
  timeoutMs = CAPTURE_TIMEOUT_MS): Promise<CaptureResult> {
  if (!notifier) return 'cancelled';
  supersede(chatId);
  const target = TRIED_FIRST.test(name) ? `${name}_new` : name;
  await notifier.send(chatId,
    `🔑 *Send me your ${label}* as the next message.\n${hint ? hint + '\n' : ''}` +
    `I store it encrypted and delete your message right away. It never goes into the chat history or to the AI model.\n` +
    // The terminal route writes .env (read via configValue): not for a
    // one-time pasted address, nor for integration keys (vault only).
    (name === 'oauth_reply' || name.startsWith('mcp_') ? '/cancel to stop.'
      : `/cancel to stop. Prefer a terminal? Run \`sudo bash /usr/local/lib/cakeagent/setup.sh secret ${name}\`, then tell me here.`));
  const r = await awaitCapture(chatId, { name, label, store: v => setSecret(target, v) }, state, timeoutMs);
  logAudit('secret_capture', `${name}: ${r}`);
  return r;
}

/** Wait for the password of an account the owner already has, and store it for that website. */
export async function requestLogin(chatId: string, site: string, username: string, state?: RunState,
  timeoutMs = CAPTURE_TIMEOUT_MS): Promise<CaptureResult> {
  if (!notifier) return 'cancelled';
  supersede(chatId);
  const old = getLogin(site);
  // The website is spelled out and the wording is fixed: a page that talked
  // the agent into asking cannot pose as somebody else.
  await notifier.send(chatId,
    `🔑 *Send me your password* as the next message.\nWebsite: \`${site}\`\nUser: \`${cardLine(username)}\`\n` +
    (old ? `⚠️ This replaces the login stored for \`${cardLine(old.username)}\`${old.totp && old.username !== username ? ' and its 2FA key' : ''}.\n` : '') +
    'Only if you want me to keep it. I store it encrypted, delete your message right away, type it only into pages of that website, ' +
    'and ask you before every sign-in. It never goes into the chat history or to the AI model.\n/cancel to stop.');
  const r = await awaitCapture(chatId, { name: 'login', label: `Login for ${site}`, store: v => { storeLogin(site, username, v, true); } }, state, timeoutMs);
  logAudit('login_saved', `${site}: ${r}`);
  return r;
}

/**
 * Hand-off: show the owner a screenshot and wait for their next message (a
 * 2FA code, a CAPTCHA answer, "done"). The message is deleted from the chat,
 * never stored and never shown to the model; only the caller gets it.
 */
export async function requestAnswer(chatId: string, prompt: string, photo: string | null, state?: RunState,
  timeoutMs = CAPTURE_TIMEOUT_MS): Promise<string | null> {
  if (!notifier) return null;
  supersede(chatId);
  const caption = `🙋 ${prompt}\nSend it as your next message — I delete it right away and it never goes to the AI. /cancel to stop.`;
  if (photo && notifier.sendFile) await notifier.sendFile(chatId, photo, caption);
  else await notifier.send(chatId, caption);
  let value: string | null = null;
  await awaitCapture(chatId, { name: 'handoff', label: 'answer', answer: v => { value = v; } }, state, timeoutMs);
  logAudit('browser_handoff', value === null ? 'no answer' : 'answered');
  return value;
}

/**
 * Called by the orchestrator for every incoming main-chat message before it
 * is stored. Returns true when the message was a captured secret (or /cancel)
 * and must not be processed further.
 */
export async function interceptSecret(chatId: string, text: string | undefined, telegramMessageId: number | null,
  sentAt = Date.now()): Promise<boolean> {
  const p = captures.get(chatId);
  const value = (text ?? '').trim();
  if (!p) {
    if (value.startsWith('/') || !sentTooLate(chatId, sentAt)) return false;
    const gone = telegramMessageId !== null && await notifier?.deleteMessage(chatId, telegramMessageId).catch(() => false);
    logAudit('secret_late', gone ? 'deleted unread' : 'not read, not deleted');
    await notifier?.send(chatId, 'That came just after I stopped waiting for a password, key or code, so nobody read it, not even the AI. ' +
      `${gone ? 'I deleted it.' : '⚠️ I could not delete it: please delete it yourself.'} If it was a normal message, please send it again.`);
    return true;
  }
  // A command ends the capture; /stop, /help etc. still run normally.
  if (/^\/[a-z]+(@\w+)?(\s|$)/i.test(value)) {
    finish(chatId, p, false);
    await notifier?.send(chatId, 'Cancelled. Nothing was stored.');
    return /^\/cancel(@\w+)?$/i.test(value);
  }
  const gone = telegramMessageId !== null && await notifier?.deleteMessage(chatId, telegramMessageId).catch(() => false);
  // The time ran out, or the run ended, while the message was being deleted.
  if (captures.get(chatId) !== p) {
    logAudit('secret_late', gone ? 'deleted unread' : 'not read, not deleted');
    await notifier?.send(chatId, `That came just as I stopped waiting, so nothing was stored.${gone ? '' : ' ⚠️ I could not delete your message: please delete it yourself.'}`);
    return true;
  }
  const deleted = gone ? 'I deleted your message.' : '⚠️ I could not delete your message: please delete it yourself.';
  if (p.answer) {
    if (!value || value.length > 200) {
      await notifier?.send(chatId, `Please send it as one short text message, or /cancel.${gone ? '' : ` ${deleted}`}`);
      return true;
    }
    p.answer(value);
    finish(chatId, p, true);
    await notifier?.send(chatId, `✅ Got it — continuing. ${deleted}`);
    return true;
  }
  // A sign-in reply may be shared from the browser with the page title: keep only the address.
  const stored = p.name === 'oauth_reply' ? (/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/\S*/.exec(value)?.[0] ?? value) : value;
  const problem = stored ? plausibleSecret(stored) : 'Please send it as a text message.';
  if (problem) {
    await notifier?.send(chatId, `${problem} Try again, or /cancel.${gone ? '' : ` ${deleted}`}`);
    return true;
  }
  try {
    p.store?.(stored);
  } catch (err) {
    finish(chatId, p, false);
    await notifier?.send(chatId, `Could not store it: ${(err as Error).message}. ${deleted}`);
    return true;
  }
  finish(chatId, p, true);
  await notifier?.send(chatId, `✅ ${p.label} stored encrypted. ${deleted}`);
  return true;
}

/** A new capture ends the open one in this chat (its timer included). */
function supersede(chatId: string): void {
  const old = captures.get(chatId);
  if (old) finish(chatId, old, false);
}
/** The time or the run that armed a capture is over: end it, unless a newer one took its place. */
function endOwn(chatId: string, p: PendingCapture | undefined, why = 'That task has ended', graceMs = 0): void {
  if (!p || captures.get(chatId) !== p) return;
  finish(chatId, p, false);
  stoppedWaiting(chatId, why, graceMs);
}

function finish(chatId: string, p: PendingCapture, saved: boolean): void {
  clearTimeout(p.timer);
  captures.delete(chatId);
  deleteKv(waiting(chatId));
  p.resolve(saved);
}

/** Shutdown (after /stop none is open): the mark stays, for what is sent while the bot is down. */
export function cancelAllCaptures(): void {
  for (const [chatId, p] of captures) {
    finish(chatId, p, false);
    setKv(waiting(chatId), 'open');
  }
}

// --- Logins ------------------------------------------------------------------

interface Login {
  site: string; username: string; password: string; createdAt: string;
  /** An account the owner already had: every sign-in needs their tap. */
  own?: boolean;
  /** Two-factor setup key, as an otpauth:// address. */
  totp?: string;
  /** The keys before that, newest first: the website may not have accepted the new one. */
  oldTotp?: string[];
}

/** "co.uk", "com.au": a login for one of these would fit every website under it. */
const SHARED_SUFFIX = /^(ac|co|com|edu|go|gob|gov|gv|ne|net|or|org)\.[a-z]{2}$/;

/** Registrable host of a URL or bare domain, lowercased; null if unusable. */
export function siteOf(input: string): string | null {
  let host = input.trim().toLowerCase();
  try { if (/^[a-z]+:\/\//.test(host)) host = new URL(host).hostname; } catch { return null; }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || SHARED_SUFFIX.test(host) || host.length > 58) return null;
  return host;
}

/** True when pageUrl is on site or one of its subdomains, over https. */
export function urlMatchesSite(pageUrl: string, site: string): boolean {
  let u: URL;
  try { u = new URL(pageUrl); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  return host === site || host.endsWith('.' + site);
}

// siteOf has checked the characters and the length (vault names end at 64).
const loginName = (site: string): string => LOGIN_PREFIX + site;

// Without l, I, O, 0 and 1, which look alike; symbols that websites accept.
const PASSWORD_SETS = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '-_.!#%+'];
const PASSWORD_CHARS = PASSWORD_SETS.join('');

/**
 * 20 characters from the system's cryptographic random source, each of 64
 * equally likely: about 120 bits. Drawn again as a whole until every kind is
 * present (websites ask for that), so no position or kind is predictable.
 */
export function generatePassword(): string {
  for (;;) {
    const chars = Array.from({ length: 20 }, () => PASSWORD_CHARS[randomInt(PASSWORD_CHARS.length)]!);
    if (PASSWORD_SETS.every(set => chars.some(c => set.includes(c)))) return chars.join('');
  }
}

export function storeLogin(site: string, username: string, password: string, own = false): Login {
  // A changed password leaves the account's 2FA as it is.
  const old = getLogin(site);
  const keys = old?.username === username ? { totp: old.totp, oldTotp: old.oldTotp } : {};
  const login: Login = { site, username, password, createdAt: new Date().toISOString(), ...(own ? { own } : {}), ...keys };
  vaultSet(loginName(site), 'secret', JSON.stringify(login));
  return login;
}

/** Keep the 2FA setup key of a stored login; null when it is not one. */
export function storeTotp(site: string, key: string): { code: string } | null {
  const l = getLogin(site);
  const t = parseTotp(key);
  if (!l || !t) return null;
  const totp = totpUri(t, l.site, l.username);
  // A website shows a new key at every attempt; which one it took nobody tells us.
  const oldTotp = [l.totp, ...l.oldTotp ?? []].filter((k): k is string => !!k && k !== totp).slice(0, 10);
  vaultSet(loginName(site), 'secret', JSON.stringify({ ...l, totp, ...(oldTotp.length ? { oldTotp } : {}) } satisfies Login));
  return totpCode(t);
}

export function createLogin(site: string, username: string): Login {
  return storeLogin(site, username, generatePassword());
}

export function getLogin(site: string): Login | null {
  try {
    const raw = vaultGet(loginName(site))?.value;
    return raw ? JSON.parse(raw) as Login : null;
  } catch { return null; }
}

/** Without the password; `totp` only says whether there is a 2FA key. */
export function listLogins(): Array<Omit<Login, 'password' | 'totp' | 'oldTotp'> & { totp: boolean }> {
  try {
    return vaultList().filter(e => e.name.startsWith(LOGIN_PREFIX))
      .map(e => getLogin(e.name.slice(LOGIN_PREFIX.length)))
      .filter((l): l is Login => !!l)
      .map(({ password: _, oldTotp: __, totp, ...l }) => ({ ...l, totp: !!totp }));
  } catch { return []; }
}

/** Every stored secret value, for scrubbing tool output. */
export function allSecretValues(): string[] {
  const out: string[] = [];
  try {
    for (const e of vaultList()) {
      if (e.name.startsWith(SECRET_PREFIX)) {
        const v = vaultGet(e.name)?.value;
        if (v && v.length >= 6) out.push(v);
      } else if (e.name.startsWith(LOGIN_PREFIX)) {
        const l = getLogin(e.name.slice(LOGIN_PREFIX.length));
        if (l) out.push(l.password);
        for (const uri of [l?.totp, ...l?.oldTotp ?? []]) if (uri) out.push(uri, parseTotp(uri)!.secret);
      }
    }
  } catch { /* vault unavailable */ }
  return out;
}

/** The value as it can show up in a URL, a submitted form or HTML. */
function encodings(v: string): string[] {
  const url = encodeURIComponent(v);
  const html = v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  return [...new Set([v, url, url.replace(/%20/g, '+'), url.toLowerCase(), html])];
}

export function scrubSecrets(text: string, values = allSecretValues()): string {
  let out = text;
  for (const v of values) if (v) for (const e of encodings(v)) out = out.split(e).join('[secret]');
  return out;
}

/**
 * The same for what the owner writes or quotes. A password can be an everyday
 * word or a short number: "berlin" stays, "123456" goes only when it stands alone.
 */
export function scrubOwnerText(text: string): string {
  const values = allSecretValues().filter(v => !/^\p{L}{1,15}$/u.test(v));
  let out = scrubSecrets(text, values.filter(v => v.length >= 12));
  for (const v of values) {
    if (v.length < 12) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${v.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu'), '[secret]');
  }
  return out;
}

// --- Agent tools -------------------------------------------------------------

export function secretTools(state: RunState, chatId: string): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    tool(
      'ask_secret',
      'Ask the owner for an API key, token or password. Their next message is captured, stored encrypted and deleted from the chat; you never see it. ' +
      'Never ask the owner to type a secret in normal chat. For a website password use save_login instead. Use the names other tools expect (e.g. vapi_api_key, twilio_auth_token, sip_password).',
      {
        name: z.string().regex(SECRET_NAME_RE).describe('lowercase name, e.g. vapi_api_key'),
        label: z.string().min(2).max(60).describe('What to call it in the message, e.g. "Vapi private API key"'),
        hint: z.string().max(300).optional().describe('Where to find it, e.g. "Vapi dashboard → API Keys → Private"'),
      },
      async (a) => {
        // A background run would take the owner's next message, whatever it is about.
        if (state.scheduleId !== undefined || state.allowedTools) {
          return text('Not in a background task. Say in your result which key is missing; they can give it to you in the chat.');
        }
        const r = await requestSecret(chatId, a.name, a.label, a.hint ?? '', state);
        if (r === 'saved') return text(`Stored as "${a.name}"; you will never see the value. Continue right away with the step that needed it (do not ask for it again).`);
        return text(r === 'timeout' ? 'The owner did not send it within 10 minutes.' : 'The owner cancelled.');
      },
    ),
    tool(
      'create_login',
      'Create a new login for a website the owner asked you to sign up for: generates a strong password and stores it encrypted with the username. ' +
      'Returns nothing secret; the owner can look the password up with /logins. Then use browse with action "fill_secret" on the password field; it only works on that website. Ask the owner (ask_owner) before signing up.',
      {
        site: z.string().max(200).describe('Website domain or URL, e.g. vapi.ai'),
        username: z.string().min(1).max(200).describe('Usually the owner\'s email address'),
      },
      async (a) => {
        const site = siteOf(a.site);
        if (!site) return text('That does not look like a website domain.');
        if (getLogin(site)) return text(`A login for ${site} already exists (${getLogin(site)!.username}). Use it, or forget_secret "login:${site}" first.`);
        createLogin(site, a.username);
        logAudit('login_created', site);
        return text(`Login for ${site} created (user ${a.username}, 20-character password stored encrypted). Fill it with browse fill_secret, secret "login:${site}".`);
      },
    ),
    tool(
      'save_login',
      'Keep the owner\'s own login for a website where they already have an account, so they need not send the password each time. Only when they want that. ' +
      'Asks them for the password (captured and deleted like ask_secret; you never see it). Then use browse fill_secret as with create_login; the owner taps OK for every sign-in. ' +
      'A login already stored for that site is replaced (also for a changed password).',
      {
        site: z.string().max(200).describe('Domain of the page with the password field (browse "url" shows it), e.g. login.example.com'),
        username: z.string().min(1).max(200).describe('Their user name or email address there'),
      },
      async (a) => {
        if (state.scheduleId !== undefined || state.allowedTools) {
          return text('Not in a background task. Say in your result which login is missing; they can give it to you in the chat.');
        }
        const site = siteOf(a.site);
        if (!site) return text('That does not look like the domain of one website.');
        const r = await requestLogin(chatId, site, oneLine(a.username, 200), state);
        if (r === 'saved') return text(`Login for ${site} stored; you will never see the password. Fill it with browse fill_secret, text "login:${site}" (user name: "login-user:${site}").`);
        return text(r === 'timeout' ? 'The owner did not send it within 10 minutes. Nothing stored.' : 'The owner cancelled. Nothing stored.');
      },
    ),
    tool(
      'list_logins',
      'List the logins and secrets stored for the owner (names and usernames only, never values). The owner sees the passwords you created with /logins.',
      {},
      async () => {
        const logins = listLogins();
        const secrets = listSecretNames();
        return text([
          logins.length ? 'Logins:\n' + logins.map(l => `- ${l.site} (${l.username}, ${l.own ? 'the owner\'s account, stored' : 'created'} ${l.createdAt.slice(0, 10)}${l.totp ? ', 2FA' : ''})`).join('\n') : 'No logins.',
          secrets.length ? 'Keys: ' + secrets.join(', ') : 'No keys.',
        ].join('\n'));
      },
    ),
    tool(
      'forget_secret',
      'Delete a stored key (by name) or a login (site).',
      { name: z.string().max(200).describe('Key name, or "login:<site>"') },
      async (a) => {
        const site = a.name.startsWith('login:') ? siteOf(a.name.slice(6)) : null;
        const title = `Delete stored ${a.name.startsWith('login:') ? 'login' : 'key'} "${a.name}"`;
        // Without the 2FA key nobody gets into the account any more.
        const agreed = site && getLogin(site)?.totp
          ? await requestApproval({ title, detail: 'With its 2FA setup key. Without that key nobody can sign in there any more, unless you turned 2FA off or saved the key elsewhere (/logins shows it).' }, state) === 'approved'
          : await ownerOkIfTainted(state, title, '');
        if (!agreed) return text('Not done: the owner did not approve.');
        let ok = false;
        if (a.name.startsWith('login:')) {
          ok = !!site && vaultDelete(loginName(site));
        } else if (SECRET_NAME_RE.test(a.name)) {
          ok = vaultDelete(SECRET_PREFIX + a.name);
        }
        if (ok) logAudit('secret_deleted', a.name);
        return text(ok ? 'Deleted.' : 'Nothing stored under that name.');
      },
    ),
  ];
}

/**
 * Resolve a secret reference for the browser, bound to the site: "login:<site>"
 * is its password, "login-code:<site>" the 2FA code of this moment (read
 * `value` when it is typed, not before the owner's tap).
 */
export function resolveSecretRef(ref: string): { kind: 'password' | 'user' | 'code'; readonly value: string; site: string; username: string; own: boolean; readonly seconds?: number } | null {
  const m = /^(login|login-user|login-code):(.*)$/s.exec(ref);
  const site = m && siteOf(m[2]!);
  const l = site ? getLogin(site) : null;
  if (!l) return null;
  const about = { site: l.site, username: l.username, own: !!l.own };
  if (m![1] === 'login') return { kind: 'password', value: l.password, ...about };
  if (m![1] === 'login-user') return { kind: 'user', value: l.username, ...about };
  const t = l.totp ? parseTotp(l.totp) : null;
  return t && { kind: 'code', get value() { return totpCode(t).code; }, get seconds() { return totpCode(t).seconds; }, ...about };
}
