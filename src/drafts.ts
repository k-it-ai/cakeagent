// Draft and invite cards: the owner's tap is the approval.
//
//  ✉️ Draft card  — the full mail, with 📤 Send / ✏️ Edit / 🗑 Discard. The
//                   agent's run does not wait: the card stays until tapped.
//                   Send goes out from the orchestrator, exactly as shown.
//  📅 Invite card — up to three free slots from the owner's calendar. A tap
//                   sends a real invitation (iMIP, .ics with METHOD:REQUEST)
//                   to the guests and puts the event in the owner's calendar.
//
// Cards live in SQLite, so a tap still works after a restart. Callback data:
// dr:<id>:[sed] and iv:<id>:[0-2x].

import { randomUUID } from 'node:crypto';
import { getDb, logAudit, checkRateLimit } from './store.js';
import { log } from './logger.js';
import type { Button } from './types.js';
import { MAX_CARD_TEXT } from './types.js';
import { literal, visible } from './security.js';
import type { OutgoingMail } from './connectors/mail.js';

export interface DraftDeps {
  send(text: string): Promise<void>;
  sendButtons(text: string, buttons: Button[][]): Promise<number>;
  edit(messageId: number, text: string, buttons?: Button[][]): Promise<void>;
  sendMail(m: OutgoingMail): Promise<string>;
  addEvent(e: { summary: string; start: Date; end: Date; location?: string; notes?: string; uid: string }): Promise<string>;
  ownerAddress(): string;
  buildIcs(e: { summary: string; start: Date; end: Date; location?: string; notes?: string; uid: string; invite: { organizer: string; attendees: string[] } }): string;
}

let deps: DraftDeps | null = null;
export function initDrafts(d: DraftDeps | null): void { deps = d; }
export function draftsReady(): boolean { return deps !== null; }

interface MailPayload { kind: 'mail'; mail: OutgoingMail }
interface InvitePayload { kind: 'invite'; to: string[]; title: string; minutes: number; location?: string; note?: string; slots: string[] }
type Payload = MailPayload | InvitePayload;

const ready = new WeakSet<object>();
function db() {
  const d = getDb();
  if (!ready.has(d)) {
    d.exec(`CREATE TABLE IF NOT EXISTS cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      message_id INTEGER, created_at INTEGER NOT NULL)`);
    ready.add(d);
  }
  return d;
}

function getCard(id: number): { id: number; payload: Payload; status: string; messageId: number | null; createdAt: number } | null {
  const r = db().prepare('SELECT id, payload, status, message_id AS messageId, created_at AS createdAt FROM cards WHERE id = ?').get(id) as
    { id: number; payload: string; status: string; messageId: number | null; createdAt: number } | undefined;
  return r ? { ...r, payload: JSON.parse(r.payload) as Payload } : null;
}
const setStatus = (id: number, status: string) => db().prepare('UPDATE cards SET status = ? WHERE id = ?').run(status, id);

// --- Mail drafts --------------------------------------------------------------

// The mail is shown as a literal block (Telegram <pre>), character for
// character: no Markdown, so `*bold*` keeps its stars and a [link](url) shows
// its real address. What the owner approves is exactly what is sent; a
// character they could not see is written out.
export const CARD_PART = 3300;

/** A card is shown whole or not at all. */
function fitsCard(text: string): void {
  if (text.length > MAX_CARD_TEXT) throw new Error('too long for a card (recipients, subject or note): shorten or split it');
}

export function mailHeader(m: OutgoingMail): string {
  return `To: ${m.to.join(', ')}${m.cc?.length ? `\nCc: ${m.cc.join(', ')}` : ''}\nSubject: ${m.subject}`;
}

/** Long bodies: the full text in parts, sent before the card. */
export function bodyParts(m: OutgoingMail): string[] {
  const body = visible(m.body);
  if (visible(mailHeader(m)).length + body.length + 2 <= CARD_PART) return [];
  const parts: string[] = [];
  for (let i = 0; i < body.length;) {
    let j = Math.min(i + CARD_PART, body.length);
    if (j < body.length && /[\uD800-\uDBFF]/.test(body[j - 1]!)) j--; // keep emoji whole
    parts.push(body.slice(i, j));
    i = j;
  }
  return parts;
}

export function mailCardText(m: OutgoingMail, status = '✉️ *Draft*'): string {
  const n = bodyParts(m).length;
  return n
    ? `${status}\n${literal(mailHeader(m))}\nThe full text (${m.body.length} characters) is in the ${n} message${n > 1 ? 's' : ''} above.`
    : `${status}\n${literal(`${mailHeader(m)}\n\n${m.body}`)}`;
}
const mailButtons = (id: number): Button[][] => [[
  { text: '📤 Send', data: `dr:${id}:s` }, { text: '✏️ Edit', data: `dr:${id}:e` }, { text: '🗑 Discard', data: `dr:${id}:d` },
]];

/** Show a draft card. Returns its id, or null when no chat is wired up. */
export async function proposeMail(m: OutgoingMail): Promise<number | null> {
  if (!deps) return null;
  fitsCard(mailCardText(m));
  const parts = bodyParts(m);
  for (const part of parts) fitsCard(literal(part));
  // A newer draft to the same people about the same thing replaces the old card.
  const key = (x: OutgoingMail) => `${[...x.to].sort().join(',')}|${x.subject.replace(/^(re|aw|fwd?|wg):\s*/i, '').toLowerCase()}`;
  const open = db().prepare("SELECT id FROM cards WHERE status IN ('open', 'editing') AND created_at > ?").all(Date.now() - 7 * 86_400_000) as Array<{ id: number }>;
  for (const { id } of open) {
    const c = getCard(id);
    if (c?.payload.kind === 'mail' && key(c.payload.mail) === key(m)) {
      setStatus(id, 'replaced');
      if (c.messageId) await deps.edit(c.messageId, mailCardText(c.payload.mail, '✉️ *Replaced by a newer draft below*')).catch(() => {});
    }
  }
  const info = db().prepare('INSERT INTO cards (payload, created_at) VALUES (?, ?)').run(JSON.stringify({ kind: 'mail', mail: m } satisfies MailPayload), Date.now());
  const id = Number(info.lastInsertRowid);
  for (const [i, part] of parts.entries()) await deps.send(`✉️ *Draft #${id}* — part ${i + 1}/${parts.length}\n${literal(part)}`);
  const messageId = await deps.sendButtons(mailCardText(m), mailButtons(id));
  db().prepare('UPDATE cards SET message_id = ? WHERE id = ?').run(messageId, id);
  logAudit('mail_card', `#${id} to=${m.to.join(',')}`);
  return id;
}

// --- Invites ------------------------------------------------------------------

export function slotLabel(d: Date): string {
  return d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function inviteCardText(p: Omit<InvitePayload, 'kind'>): string {
  const details = `${p.title} (${p.minutes} min)\nWith: ${p.to.join(', ')}${p.location ? `\nWhere: ${p.location}` : ''}${p.note ? `\n\n${p.note}` : ''}`;
  return `📅 *Invite*\n${literal(details)}\nPick a time — I send the invitation and add it to your calendar:`;
}

const inviteButtons = (id: number, slots: string[]): Button[][] => [
  ...slots.map((s, i) => [{ text: `🕐 ${slotLabel(new Date(s))}`, data: `iv:${id}:${i}` }]),
  [{ text: '❌ Cancel', data: `iv:${id}:x` }],
];

export async function proposeInvite(p: Omit<InvitePayload, 'kind'>): Promise<number | null> {
  if (!deps) return null;
  fitsCard(inviteCardText(p));
  const info = db().prepare('INSERT INTO cards (payload, created_at) VALUES (?, ?)').run(JSON.stringify({ kind: 'invite', ...p } satisfies InvitePayload), Date.now());
  const id = Number(info.lastInsertRowid);
  const messageId = await deps.sendButtons(inviteCardText(p), inviteButtons(id, p.slots));
  db().prepare('UPDATE cards SET message_id = ? WHERE id = ?').run(messageId, id);
  logAudit('invite_card', `#${id} to=${p.to.join(',')}`);
  return id;
}

// --- Buttons ----------------------------------------------------------------------

// A second tap shows the card as the first one left it.
const MAIL_DONE: Record<string, string> = {
  sent: '✅ *Sent*',
  discarded: '🗑 *Discarded*',
  replaced: '✉️ *Replaced by a newer draft below*',
};

/** A tap on a draft or invite card. Returns the new card text (buttons gone). */
export async function handleCardButton(data: string, messageId?: number): Promise<{ text: string; toast: string; buttons?: Button[][] }> {
  const m = /^(dr|iv):(\d{1,9}):([sedx0-2])$/.exec(data);
  const c = m ? getCard(Number(m[2])) : null;
  // The button must sit on this card's own message: after a restore the
  // database hands out ids again, and an older message's button would
  // otherwise act on a newer card. (Telegram never reuses message ids.)
  const foreign = !!c && c.messageId !== null && messageId !== undefined && c.messageId !== messageId;
  if (!m || !c || !deps || foreign) return { text: 'This card is no longer open.', toast: 'No longer open' };
  if (c.status !== 'open' && c.status !== 'editing') {
    const label = MAIL_DONE[c.status] ?? `✉️ *${c.status[0]!.toUpperCase()}${c.status.slice(1)}*`;
    return { text: c.payload.kind === 'mail' ? mailCardText(c.payload.mail, label) : `${inviteCardText(c.payload)}\n\n_(${c.status})_`, toast: `Already ${c.status}` };
  }
  if (c.payload.kind === 'mail' && m[1] === 'dr') {
    const mail = c.payload.mail;
    if (m[3] === 'd') { setStatus(c.id, 'discarded'); logAudit('mail_discarded', `#${c.id}`); return { text: mailCardText(mail, '🗑 *Discarded*'), toast: 'Discarded' }; }
    if (m[3] === 'e') {
      setStatus(c.id, 'editing');
      return { text: mailCardText(mail, '✏️ *Tell me what to change — I\'ll show you a new draft.*'), toast: 'Tell me what to change', buttons: mailButtons(c.id) };
    }
    if (!checkRateLimit('tool:send_mail', 20, 60 * 60_000)) return { text: mailCardText(mail), toast: 'Limit: 20 mails per hour — try later', buttons: mailButtons(c.id) };
    setStatus(c.id, 'sending');
    try {
      await deps.sendMail(mail);
    } catch (err) {
      setStatus(c.id, 'open');
      log.warn({ context: 'drafts', err: (err as Error).message }, 'Send failed');
      return { text: mailCardText(mail, `⚠️ *Not sent:* ${(err as Error).message.slice(0, 150)}`), toast: 'Not sent', buttons: mailButtons(c.id) };
    }
    setStatus(c.id, 'sent');
    logAudit('mail_sent', `to=${mail.to.join(',')} subject=${mail.subject.slice(0, 80)}`);
    return { text: mailCardText(mail, '✅ *Sent*'), toast: 'Sent' };
  }
  if (c.payload.kind === 'invite' && m[1] === 'iv') {
    const p = c.payload;
    if (m[3] === 'x') { setStatus(c.id, 'cancelled'); return { text: `❌ No invite sent: ${p.title}`, toast: 'Cancelled' }; }
    const slot = p.slots[Number(m[3])];
    const buttons = inviteButtons(c.id, p.slots);
    if (!slot) return { text: inviteCardText(p), toast: 'Unknown slot', buttons };
    // A slot that has begun (the card was tapped late) is no invitation any more.
    if (Date.parse(slot) <= Date.now()) return { text: inviteCardText(p), toast: 'That time has passed — ask me for new slots', buttons };
    if (!checkRateLimit('tool:send_mail', 20, 60 * 60_000)) return { text: inviteCardText(p), toast: 'Limit: 20 mails per hour — try later', buttons };
    setStatus(c.id, 'sending');
    const start = new Date(slot), end = new Date(start.getTime() + p.minutes * 60_000);
    const uid = `${randomUUID()}@cakeagent`;
    const ev = { summary: p.title, start, end, location: p.location, notes: p.note, uid };
    const organizer = deps.ownerAddress();
    try {
      await deps.sendMail({
        to: p.to, subject: `Invitation: ${p.title} — ${slotLabel(start)}`,
        body: `${p.note ? `${p.note}\n\n` : ''}${p.title}\n${slotLabel(start)} (${p.minutes} min)${p.location ? `\n${p.location}` : ''}\n\nThe invitation is attached — accept it in your calendar.`,
        icalEvent: deps.buildIcs({ ...ev, invite: { organizer, attendees: p.to } }),
      });
    } catch (err) {
      setStatus(c.id, 'open');
      return { text: `${inviteCardText(p)}\n\n⚠️ Not sent: ${(err as Error).message.slice(0, 150)}`, toast: 'Not sent', buttons };
    }
    setStatus(c.id, 'sent');
    logAudit('mail_sent', `invite to=${p.to.join(',')} ${p.title.slice(0, 60)}`);
    let cal = '';
    try { cal = ` and added to ${await deps.addEvent({ ...ev, notes: `${p.note ? `${p.note}\n` : ''}Invited: ${p.to.join(', ')}` })}`; logAudit('calendar_added', `${p.title.slice(0, 80)} @ ${slot}`); }
    catch (err) { cal = ` — but I could not add it to your calendar (${(err as Error).message.slice(0, 80)})`; }
    return { text: `✅ Invited ${p.to.join(', ')} to ${p.title}, ${slotLabel(start)}${cal}.`, toast: 'Invitation sent' };
  }
  return { text: 'This card is no longer open.', toast: 'No longer open' };
}
