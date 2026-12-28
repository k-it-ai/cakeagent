// Newsletters: who sends them, and leaving one with a tap. The address to
// leave comes from the List-Unsubscribe header of the sender's newest mail.
// The tap is the approval; what happens, in this order:
//   1. one-click (RFC 8058): a POST to the https address in the header
//   2. a short mail from the owner's address, when the header names a mailbox
//   3. otherwise the owner gets the link to open

import { createHash } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { checkRateLimit, deleteKv, getDb, getKvJson, logAudit, setKv } from './store.js';
import { isSafeOutboundUrl, oneLine, safeFetch } from './security.js';
import { displayName, EMAIL_RE, mailConfigured } from './connectors/mail.js';
import type { OutgoingMail } from './connectors/mail.js';
import type { Button } from './types.js';
import { toolText as text } from './types.js';

interface UnsubscribeDeps {
  sendButtons(text: string, buttons: Button[][]): Promise<unknown>;
  sendMail(m: OutgoingMail): Promise<unknown>;
  fetch?: typeof safeFetch;
}
let deps: UnsubscribeDeps | null = null;
export function initUnsubscribe(d: UnsubscribeDeps | null): void { deps = d; }

interface Ways { oneClick?: string; mailto?: { to: string; subject: string }; link?: string }
/** `at` is also what pruneOldData goes by. */
interface Newsletter extends Ways { name: string; sender: string; count: number; at: number }

// The mail goes out in the owner's name and the sender chose the subject: only
// a code or a request to leave, not a sentence to someone else.
const safeSubject = (s: string) => (/^\S{1,200}$/.test(s) || (s.length <= 200 && /unsub|remove|leave|abmeld|austrag/i.test(s)) ? oneLine(s, 200) : 'unsubscribe');

/** The ways out a mail offers. */
export function unsubscribeWays(headers: Record<string, string>): Ways {
  const out: Ways = {};
  for (const [, raw] of (headers['list-unsubscribe'] ?? '').slice(0, 8000).matchAll(/<([^<>]+)>/g)) {
    const url = raw!.replace(/\s/g, '');
    if (/^mailto:/i.test(url)) {
      const [to = '', query = ''] = url.slice(7).split('?');
      let address = '';
      try { address = decodeURIComponent(to); } catch { /* broken */ }
      if (!out.mailto && EMAIL_RE.test(address)) out.mailto = { to: address, subject: safeSubject(new URLSearchParams(query).get('subject') ?? '') };
    } else if (!out.link && url.length <= 2000 && isSafeOutboundUrl(url).ok) {
      out.link = url;
      if (/^\s*List-Unsubscribe=One-Click\s*$/i.test(headers['list-unsubscribe-post'] ?? '')) out.oneClick = url;
    }
  }
  return out;
}

const PREFIX = 'unsub:';

/** Remember how to leave this sender's list. Returns the button for it, or null when the mail offers no way out. */
export function noteNewsletter(m: { from: string; sender: string; headers: Record<string, string> }, now = Date.now()): Button | null {
  const ways = unsubscribeWays(m.headers);
  if (!m.sender || (!ways.mailto && !ways.link)) return null;
  const id = createHash('sha256').update(m.sender).digest('hex').slice(0, 16);
  const count = (getKvJson<Newsletter>(PREFIX + id)?.count ?? 0) + 1;
  setKv(PREFIX + id, JSON.stringify({ ...ways, name: displayName(m.from).slice(0, 80), sender: m.sender, count, at: now } satisfies Newsletter));
  return { text: '🚫 Unsubscribe', data: `un:${id}:a` };
}

/** The senders with the most newsletters, one button each. */
export function newslettersView(): { text: string; buttons: Button[][] } {
  const rows = (getDb().prepare(`SELECT key, value FROM kv WHERE key LIKE '${PREFIX}%'`).all() as Array<{ key: string; value: string }>)
    .map(r => ({ id: r.key.slice(PREFIX.length), ...JSON.parse(r.value) as Newsletter }))
    .sort((a, b) => b.count - a.count).slice(0, 12);
  if (!rows.length) return { text: 'No newsletters noticed so far (I count them as they arrive).', buttons: [] };
  return {
    text: '🚫 *Newsletters* — tap one to unsubscribe',
    buttons: rows.map(r => [{ text: `${r.name || r.sender} (${r.count})`.slice(0, 60), data: `un:${r.id}:l` }]),
  };
}

/** A tap. `list` when it was on the list above, `message` when the owner has to do something. */
export async function handleUnsubscribe(data: string): Promise<{ toast: string; message?: string; list: boolean }> {
  const m = /^un:([0-9a-f]{16}):([al])$/.exec(data);
  const list = m?.[2] === 'l';
  const n = m ? getKvJson<Newsletter>(PREFIX + m[1]) : null;
  if (!m || !n || !deps) return { toast: 'Already done, or too long ago', list };
  const finish = (how: string, r: { toast: string; message?: string }) => {
    deleteKv(PREFIX + m[1]);
    logAudit('unsubscribed', `${n.sender} (${how})`);
    return { ...r, list };
  };
  const name = n.name || n.sender;
  if (n.oneClick) {
    try {
      const res = await (deps.fetch ?? safeFetch)(n.oneClick, {
        method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'manual',
      }, 0, 15_000);
      await res.body?.cancel();
      if (res.ok) return finish('one-click', { toast: `Unsubscribed from ${name}. It can take a few days.`.slice(0, 190) });
    } catch { /* the next way */ }
  }
  if (n.mailto) {
    if (!checkRateLimit('tool:send_mail', 20, 60 * 60_000)) return { toast: 'Limit: 20 mails per hour — try later', list };
    try {
      await deps.sendMail({ to: [n.mailto.to], subject: n.mailto.subject, body: 'unsubscribe' });
      logAudit('mail_sent', `unsubscribe to=${n.mailto.to}`);
      return finish('mail', { toast: `Unsubscribe mail sent to ${name}. It can take a few days.`.slice(0, 190) });
    } catch { /* the next way */ }
  }
  if (n.link) return finish('link', { toast: 'This one needs your tap on their page', message: `🚫 ${name} only lets you unsubscribe on their page:\n${n.link}` });
  return { toast: 'That did not work. Try again later.', list };
}

export function unsubscribeTools(): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return !mailConfigured() ? [] : [
    tool(
      'newsletters',
      'Show the owner the newsletters they get, most frequent first, each with a button to unsubscribe. Use it when they complain about newsletters or want to clean up their inbox. ' +
      'Never unsubscribe through links in mails or the browser instead.',
      {},
      async () => {
        const v = newslettersView();
        if (!v.buttons.length) return text(v.text);
        await deps?.sendButtons(v.text, v.buttons);
        return text('Shown with buttons; nothing more to do.');
      },
    ),
  ];
}
