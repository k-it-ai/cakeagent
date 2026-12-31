// /logins: the stored website logins for the owner's own eyes, handled by the
// orchestrator without the model. A tap turns the list into one login; after a
// minute it is the list again. An edited message makes no notification, so the
// password does not show up on a lock screen or another device's banner. The
// password of an account the owner already had is never shown: they know it,
// and whoever holds their phone need not.

import { createHash } from 'node:crypto';
import { cardLine } from './security.js';
import { getLogin, listLogins } from './secrets.js';
import { deleteKv, getKv, logAudit, setKv } from './store.js';
import { parseTotp, setupKey, totpCode } from './totp.js';
import type { Button } from './types.js';

type View = { text: string; buttons: Button[][] };

const MAX_LISTED = 25;
const SHOW_MS = 60_000;
/** First character of a shown login: a reply that quotes one is not passed on. */
export const LOGIN_MARK = '🔓';
const id = (site: string) => createHash('sha256').update(site).digest('hex').slice(0, 16);

export function loginsView(filter = ''): View {
  const all = listLogins();
  if (!all.length) return { text: 'No website logins stored yet. I keep one when you ask me to sign you up somewhere, or when you say "remember my login for …".', buttons: [] };
  const hits = all.filter(l => l.site.includes(filter.trim().toLowerCase()));
  const listed = hits.slice(0, MAX_LISTED);
  return {
    text: `🔑 *Your logins*\nTap one to see it for a minute.\n\n` +
      (listed.map(l => `• ${l.site} — \`${cardLine(l.username).slice(0, 50)}\`${l.own ? ' · your own' : ''}${l.totp ? ' · 2FA' : ''}`).join('\n') || 'None with that name.') +
      (hits.length > listed.length ? `\n…and ${hits.length - listed.length} more: \`/logins part-of-the-name\`` : '') +
      '\n\n*All of them for another password app:* type this on your computer (not here), with your server\'s address:\n' +
      '```\nssh root@SERVER bash /usr/local/lib/cakeagent/setup.sh export-logins > logins.csv\n```',
    buttons: listed.map(l => [{ text: `👁 ${l.site}`, data: `lg:${id(l.site)}` }]),
  };
}

/** One login in full; null when the button's login is gone. */
export function loginCard(data: string, now = Date.now()): (View & { site: string }) | null {
  const hit = listLogins().find(l => data === `lg:${id(l.site)}`);
  const l = hit && getLogin(hit.site);
  if (!l) return null;
  const lines = [`${LOGIN_MARK} *${l.site}*`, `User: \`${cardLine(l.username)}\``,
    l.own ? 'Password: the one you gave me. I don\'t show it.' : `Password: \`${l.password}\``];
  const t = l.totp ? parseTotp(l.totp) : null;
  if (t) {
    const { code, seconds } = totpCode(t, now);
    lines.push(`2FA code: \`${code}\` (${seconds} s left)`, `2FA setup key, for your own password app: \`${setupKey(l.totp!)}\``);
    if (l.oldTotp) lines.push(`Before that, if the website did not take the new one: ${l.oldTotp.map(k => `\`${setupKey(k)}\``).join(', ')}`);
  }
  return { site: l.site, text: `${lines.join('\n')}\n\nTap a value to copy it. Hidden again in a minute.`, buttons: [[{ text: '🙈 Hide now', data: 'lg:hide' }]] };
}

interface Chat {
  edit(messageId: number, v: View): Promise<boolean>;
  remove(messageId: number): Promise<boolean>;
}
let chat: Chat | null = null;
let timer: NodeJS.Timeout | null = null;
/** The message that shows a login right now; kept across a restart. */
const SHOWN_KEY = 'login_shown';

/** Also at startup, for a login the last process left on the screen. */
export function initLogins(c: Chat): void { chat = c; }

// One at a time: a late answer to "hide" must not undo the note of the login shown after it.
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const p = last.then(work);
  last = p.catch(() => {});
  return p;
}

/** Put the list back; a message that cannot be changed is deleted, or tried again. */
export const hideLogin = (tries = 10): Promise<void> => inTurn(() => hide(tries));

async function hide(tries = 10): Promise<void> {
  if (timer) { clearTimeout(timer); timer = null; }
  const messageId = Number(getKv(SHOWN_KEY));
  if (!messageId || !chat) return;
  if (await chat.edit(messageId, loginsView()) || await chat.remove(messageId)) {
    deleteKv(SHOWN_KEY);
  } else if (tries > 1) {
    timer = setTimeout(() => { hideLogin(tries - 1).catch(() => {}); }, SHOW_MS);
    timer.unref();
  }
}

/** A tap on a /logins button. Returns the short answer Telegram shows. */
export const handleLoginButton = (data: string, messageId: number, showMs = SHOW_MS): Promise<string> => inTurn(() => show(data, messageId, showMs));

async function show(data: string, messageId: number, showMs: number): Promise<string> {
  await hide();
  if (data === 'lg:hide') return 'Hidden';
  const card = loginCard(data);
  if (!card || !chat) return 'Not stored any more. Send /logins again.';
  // Noted first: a crash in between must not leave it on the screen.
  setKv(SHOWN_KEY, String(messageId));
  logAudit('login_shown', card.site);
  const shown = await chat.edit(messageId, card);
  // Also after an error: a request that timed out may still have arrived.
  timer = setTimeout(() => { hideLogin().catch(() => {}); }, showMs);
  return shown ? '' : 'Telegram did not take it. Send /logins again.';
}
