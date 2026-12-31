// Mail over IMAP (read, search, draft, move) and SMTP (send). Credentials stay
// in the orchestrator (.env or vault) and never reach the agent process.

import { ImapFlow } from 'imapflow';
import type { FetchMessageObject, MessageStructureObject } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { htmlToText } from '../security.js';
import { configValue } from '../secrets.js';
import { log } from '../logger.js';

interface MailSummary {
  uid: number;
  from: string;
  subject: string;
  date: string;
  unread: boolean;
  flagged: boolean;
}

interface MailMessage extends MailSummary {
  to: string;
  messageId?: string;
  references?: string;
  text: string;
  attachments: string[];
}

export function mailConfigured(env = process.env): boolean {
  return !!(configValue('MAIL_ADDRESS', env) && configValue('MAIL_IMAP_HOST', env) && configValue('MAIL_PASSWORD', env));
}

export interface MailConfig { address: string; user: string; pass: string; imapHost: string; imapPort: number; smtpHost: string; smtpPort: number }

function cfg(): MailConfig {
  const v = (k: string) => configValue(k) ?? '';
  const address = v('MAIL_ADDRESS');
  return {
    address,
    user: v('MAIL_USERNAME') || address,
    pass: v('MAIL_PASSWORD'),
    imapHost: v('MAIL_IMAP_HOST'),
    imapPort: Number(v('MAIL_IMAP_PORT') || 993),
    smtpHost: v('MAIL_SMTP_HOST'),
    smtpPort: Number(v('MAIL_SMTP_PORT') || 465),
  };
}

/** idleSoon: enter IDLE 1 s after a command instead of 15 s (the watcher, so new mail is pushed at once). */
export function newImapClient(c: MailConfig = cfg(), idleSoon = false): ImapFlow {
  const client = new ImapFlow({
    host: c.imapHost, port: c.imapPort, secure: true,
    auth: { user: c.user, pass: c.pass },
    logger: false,
    ...(idleSoon ? { autoIdleDelay: 1_000 } : {}),
  });
  // Without a listener a dropped connection would end the whole process.
  client.on('error', err => log.warn({ context: 'mail', err: (err as Error).message }, 'IMAP connection error'));
  return client;
}

export async function withImap<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = newImapClient();
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

/** The topmost Authentication-Results of the newest inbox mails (undefined where a mail has none). */
export async function recentAuthResults(n = 10): Promise<Array<string | undefined>> {
  return withImap(async client => {
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    if (!box.exists) return [];
    const out: Array<string | undefined> = [];
    for await (const m of client.fetch(`${Math.max(1, box.exists - n + 1)}:*`, { headers: ['authentication-results'] })) {
      const text = (m.headers?.toString('utf-8') ?? '').replace(/\r?\n[ \t]+/g, ' ');
      out.push(/^authentication-results:\s*(.*)$/im.exec(text)?.[1]?.trim());
    }
    return out;
  });
}

const SENT: [string, string[]] = ['\\Sent', ['Sent', 'Sent Messages', 'Sent Items', 'Gesendet', 'INBOX.Sent']];
/** Addresses nobody reads. */
export const NO_REPLY = /(^|[._-])(no-?reply|do-?not-?reply|mailer-daemon|notifications?)([._+-]|@)/i;

/** Mailbox path for a special-use folder (\Drafts, \Archive, \Sent, \Junk). */
async function specialFolder(client: ImapFlow, use: string, fallbacks: string[]): Promise<string | null> {
  const boxes = await client.list();
  const hit = boxes.find(b => b.specialUse === use)
    ?? boxes.find(b => fallbacks.some(f => b.path.toLowerCase() === f.toLowerCase()));
  return hit?.path ?? null;
}

function addr(list?: Array<{ name?: string; address?: string }>): string {
  return (list ?? []).map(a => a.name ? `${a.name} <${a.address ?? ''}>` : a.address ?? '').join(', ');
}

/** One connection with this folder open. */
function withMailbox<T>(folder: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  return withImap(client => inFolder(client, folder, () => fn(client)));
}

async function inFolder<T>(client: ImapFlow, folder: string, fn: () => Promise<T>, readOnly = false): Promise<T> {
  const lock = await client.getMailboxLock(folder, { readOnly });
  try { return await fn(); } finally { lock.release(); }
}

const toSummary = (m: FetchMessageObject): MailSummary => ({
  uid: m.uid,
  from: addr(m.envelope?.from),
  subject: m.envelope?.subject ?? '(no subject)',
  date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : '',
  unread: !m.flags?.has('\\Seen'),
  flagged: !!m.flags?.has('\\Flagged'),
});

async function summarize(client: ImapFlow, uids: number[]): Promise<MailSummary[]> {
  if (uids.length === 0) return [];
  const out: MailSummary[] = [];
  for await (const m of client.fetch(uids.join(','), { envelope: true, flags: true, uid: true }, { uid: true })) {
    out.push(toSummary(m));
  }
  return out.sort((a, b) => b.uid - a.uid);
}

export async function listMail(opts: { folder?: string; unreadOnly?: boolean; limit?: number }): Promise<MailSummary[]> {
  return withMailbox(opts.folder ?? 'INBOX', async client => {
    const query = opts.unreadOnly ? { seen: false } : { all: true };
    const uids = (await client.search(query, { uid: true })) || [];
    return summarize(client, uids.slice(-(opts.limit ?? 20)));
  });
}

export async function searchMail(query: string, limit = 20, folder = 'INBOX'): Promise<MailSummary[]> {
  return withMailbox(folder, async client => {
    const uids = (await client.search({ or: [{ subject: query }, { from: query }, { body: query }] }, { uid: true })) || [];
    return summarize(client, uids.slice(-limit));
  });
}

function findPart(node: MessageStructureObject | undefined, type: string): string | null {
  if (!node) return null;
  if (node.type === type && node.disposition !== 'attachment') return node.part ?? '1';
  for (const child of node.childNodes ?? []) {
    const p = findPart(child, type);
    if (p) return p;
  }
  return null;
}

export interface DocPart { part: string; name: string; type: string }

/** PDF and image attachments: candidates for the receipt archive. */
export function documentParts(node: MessageStructureObject | undefined, out: DocPart[] = []): DocPart[] {
  if (!node) return out;
  const name = node.dispositionParameters?.filename ?? node.parameters?.name;
  const type = (node.type ?? '').toLowerCase();
  if (node.part && /^(application\/pdf|image\/(jpeg|png|heic|webp))$/.test(type) && (node.disposition === 'attachment' || name)) {
    out.push({ part: node.part, name: (name ?? 'document').slice(0, 120), type });
  }
  for (const c of node.childNodes ?? []) documentParts(c, out);
  return out.slice(0, 5);
}

/** The calendar file of an invitation or booking (text/calendar, or an attached .ics). */
export function calendarPart(node: MessageStructureObject | undefined): string | undefined {
  if (!node) return undefined;
  const name = node.dispositionParameters?.filename ?? node.parameters?.name ?? '';
  if (/^(text\/calendar|application\/ics)$/i.test(node.type ?? '') || (!node.childNodes && /\.ics$/i.test(name))) return node.part ?? '1';
  for (const c of node.childNodes ?? []) { const p = calendarPart(c); if (p) return p; }
  return undefined;
}

function attachmentNames(node: MessageStructureObject | undefined, out: string[] = []): string[] {
  if (!node) return out;
  const name = node.dispositionParameters?.filename ?? node.parameters?.name;
  if (node.disposition === 'attachment' || (name && !node.type.startsWith('text/'))) out.push(`${name ?? 'file'} (part ${node.part ?? '1'}, ${node.type})`);
  for (const c of node.childNodes ?? []) attachmentNames(c, out);
  return out;
}

/** Read a downloaded part; past maxBytes either cut (body text) or throw (attachments). */
async function collect(content: AsyncIterable<unknown>, maxBytes: number, cut: boolean): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of content) {
    total += (chunk as Buffer).length;
    if (total > maxBytes && !cut) throw new Error('Attachment too large');
    chunks.push(chunk as Buffer);
    if (total > maxBytes) break;
  }
  return Buffer.concat(chunks);
}

async function readPart(client: ImapFlow, uid: number, part: string, maxBytes: number): Promise<string> {
  const dl = await client.download(String(uid), part, { uid: true, maxBytes });
  if (!('content' in dl) || !dl.content) return '';
  return (await collect(dl.content, maxBytes, true)).toString('utf-8');
}

async function readOne(client: ImapFlow, uid: number, maxChars: number): Promise<MailMessage | null> {
  const m = await client.fetchOne(String(uid), { envelope: true, flags: true, bodyStructure: true, uid: true, headers: ['references'] }, { uid: true });
  if (!m) return null;
  let text = '';
  const plain = findPart(m.bodyStructure, 'text/plain');
  if (plain) text = await readPart(client, uid, plain, 256 * 1024);
  else {
    const html = findPart(m.bodyStructure, 'text/html');
    if (html) text = htmlToText(await readPart(client, uid, html, 512 * 1024));
  }
  const refs = m.headers?.toString('utf-8').replace(/^references:\s*/i, '').replace(/\s+/g, ' ').trim();
  return {
    ...toSummary(m),
    to: addr(m.envelope?.to),
    messageId: m.envelope?.messageId,
    references: refs || undefined,
    text: text.slice(0, maxChars),
    attachments: attachmentNames(m.bodyStructure),
  };
}

/**
 * Mail the owner sent to one person `days` to `days` + 7 days ago, with nothing
 * from that person since and no later mail to them: at most the 10 newest.
 * Answers are looked for in the inbox and the archive.
 */
export async function unanswered(days: number, now = new Date()): Promise<Array<MailMessage & { address: string }>> {
  const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
  return withImap(async client => {
    const sent = await specialFolder(client, ...SENT);
    if (!sent) return [];
    const own = cfg().address.toLowerCase();
    // The last mail to each person; one to several people waits for nobody in particular.
    const last = new Map<string, MailMessage & { address: string; at: number }>();
    await inFolder(client, sent, async () => {
      const found: Array<{ uid: number; address: string; at: number }> = [];
      const uids = (await client.search({ since: ago(days + 7) }, { uid: true })) || [];
      if (!uids.length) return;
      for await (const m of client.fetch(uids.slice(-500).join(','), { envelope: true, internalDate: true, uid: true }, { uid: true })) {
        const at = new Date(m.envelope?.date ?? m.internalDate ?? now).getTime();
        for (const a of m.envelope?.to ?? []) found.push({ uid: (m.envelope?.to?.length ?? 0) > 1 ? 0 : m.uid, address: (a.address ?? '').toLowerCase(), at });
      }
      const newest = new Map(found.sort((a, b) => a.at - b.at).map(f => [f.address, f]));
      const due = [...newest.values()].filter(f => f.uid && f.at <= ago(days).getTime() && f.at >= ago(days + 7).getTime() && f.address !== own && EMAIL_RE.test(f.address) && !NO_REPLY.test(f.address));
      for (const f of due.slice(-10)) {
        const m = await readOne(client, f.uid, 3000);
        if (m) last.set(f.address, { ...m, address: f.address, at: f.at });
      }
    }, true);
    const folders = new Set(['INBOX', await specialFolder(client, '\\Archive', ['Archive', 'Archiv']), await specialFolder(client, '\\All', [])]);
    for (const folder of folders) {
      if (!folder || !last.size) continue;
      await inFolder(client, folder, async () => {
        for (const [address, m] of last) {
          const uids = (await client.search({ from: address, since: new Date(m.at - 86_400_000) }, { uid: true })) || [];
          if (!uids.length) continue;
          for await (const a of client.fetch(uids.join(','), { internalDate: true, uid: true }, { uid: true })) {
            if (new Date(a.internalDate ?? 0).getTime() > m.at) last.delete(address);
          }
        }
      }, true);
    }
    return [...last.values()];
  });
}

export async function readMail(uid: number, folder = 'INBOX', maxChars = 20_000): Promise<MailMessage | null> {
  return withMailbox(folder, client => readOne(client, uid, maxChars));
}

/** Several mails over one connection; a mail that cannot be read is left out. */
export async function readMails(uids: number[], folder = 'INBOX', maxChars = 20_000): Promise<Map<number, MailMessage>> {
  const out = new Map<number, MailMessage>();
  if (!uids.length) return out;
  await withMailbox(folder, async client => {
    for (const uid of uids) {
      try { const m = await readOne(client, uid, maxChars); if (m) out.set(uid, m); } catch { /* headers only */ }
    }
  });
  return out;
}

/** Download one attachment part (for receipts). */
export async function downloadAttachment(uid: number, part: string, folder = 'INBOX', maxBytes = 20 * 1024 * 1024): Promise<{ data: Buffer; filename: string; contentType: string } | null> {
  return withMailbox(folder, async client => {
    // One byte more than allowed: imapflow cuts at maxBytes, so a file of
    // exactly the limit and a larger (cut, broken) one would look the same.
    const dl = await client.download(String(uid), part, { uid: true, maxBytes: maxBytes + 1 });
    if (!('content' in dl) || !dl.content) return null;
    return { data: await collect(dl.content, maxBytes, false), filename: dl.meta?.filename ?? 'attachment', contentType: dl.meta?.contentType ?? 'application/octet-stream' };
  });
}

export async function moveMail(uid: number, to: 'archive' | 'junk' | string, folder = 'INBOX', markRead = false): Promise<string> {
  return withImap(async client => {
    // Gmail has no archive folder: archived mail is in "All Mail", whatever its name in the owner's language.
    const dest = to === 'archive' ? await specialFolder(client, '\\Archive', ['Archive', 'Archives', 'Archiv']) ?? await specialFolder(client, '\\All', [])
      : to === 'junk' ? await specialFolder(client, '\\Junk', ['Junk', 'Spam', '[Gmail]/Spam'])
      : to;
    if (!dest) throw new Error(`No ${to} folder found`);
    const lock = await client.getMailboxLock(folder);
    try {
      if (markRead) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      const ok = await client.messageMove(String(uid), dest, { uid: true });
      if (!ok) throw new Error('Move failed');
      return dest;
    } finally { lock.release(); }
  });
}

export interface OutgoingMail {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
  /** iCalendar text with its METHOD: sent as a real invitation, or as the answer to one (iMIP). */
  icalEvent?: string;
}

/** "Anna Example <anna@example.com>" → "Anna Example". */
export function displayName(from: string): string {
  const at = from.endsWith('>') ? from.indexOf('<') : -1;
  return at < 0 ? from : from.slice(0, at).trimEnd();
}

export const EMAIL_RE = /^[^\s@<>(),;:"]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

function mailOptions(m: OutgoingMail) {
  return {
    from: cfg().address,
    to: m.to.join(', '),
    cc: m.cc?.length ? m.cc.join(', ') : undefined,
    subject: m.subject,
    text: m.body,
    inReplyTo: m.inReplyTo,
    references: m.references ? `${m.references} ${m.inReplyTo ?? ''}`.trim() : m.inReplyTo,
    ...(m.icalEvent ? { icalEvent: { method: /^METHOD:(\w+)/m.exec(m.icalEvent)?.[1] ?? 'REQUEST', filename: 'invite.ics', content: m.icalEvent } } : {}),
  };
}

/** The owner's own mail address (organizer of invitations). */
export function ownerAddress(): string { return cfg().address; }

export async function saveDraft(m: OutgoingMail): Promise<string> {
  const raw = await new MailComposer(mailOptions(m)).compile().build();
  return withImap(async client => {
    const drafts = await specialFolder(client, '\\Drafts', ['Drafts', '[Gmail]/Drafts']);
    if (!drafts) throw new Error('No Drafts folder found');
    await client.append(drafts, raw, ['\\Draft', '\\Seen']);
    return drafts;
  });
}

function smtpTransport(c: MailConfig) {
  return nodemailer.createTransport({
    host: c.smtpHost, port: c.smtpPort, secure: c.smtpPort === 465,
    requireTLS: c.smtpPort !== 465,
    auth: { user: c.user, pass: c.pass },
    // nodemailer waits up to 10 minutes on a silent server by default.
    connectionTimeout: 20_000, greetingTimeout: 20_000, socketTimeout: 60_000,
  });
}

/** A failed login test; `rejected` when the server refused the user name or password. */
export class MailLoginError extends Error {
  constructor(message: string, readonly rejected: boolean) { super(message); }
}

/** Log in to IMAP and SMTP once with the given settings (chat setup). */
export async function testMailLogin(c: MailConfig): Promise<void> {
  const client = newImapClient(c);
  try {
    await client.connect();
  } catch (err) {
    const rejected = (err as { authenticationFailed?: boolean }).authenticationFailed === true;
    throw new MailLoginError(`IMAP ${rejected ? 'login rejected' : 'server not usable'}: ${(err as Error).message}`, rejected);
  } finally {
    await client.logout().catch(() => client.close());
  }
  if (c.smtpHost) {
    try { await smtpTransport(c).verify(); } catch (err) {
      const rejected = (err as { code?: string }).code === 'EAUTH';
      throw new MailLoginError(`SMTP ${rejected ? 'login rejected' : 'server not usable'}: ${(err as Error).message}`, rejected);
    }
  }
}

export async function sendMail(m: OutgoingMail): Promise<string> {
  const c = cfg();
  if (!c.smtpHost) throw new Error('No SMTP server configured');
  const node = new MailComposer(mailOptions(m)).compile();
  const raw = await node.build();
  await smtpTransport(c).sendMail({ envelope: node.getEnvelope(), raw });
  // Gmail files SMTP mail in Sent itself; elsewhere keep the same bytes there,
  // so the owner sees in their mail app what went out.
  if (!/(^|\.)gmail\.com$/i.test(c.imapHost)) {
    await withImap(async client => {
      const sent = await specialFolder(client, ...SENT);
      if (sent) await client.append(sent, raw, ['\\Seen']);
    }).catch(err => log.warn({ context: 'mail', err: (err as Error).message }, 'Sent, but no copy saved in the Sent folder'));
  }
  return node.messageId();
}
