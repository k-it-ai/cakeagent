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
import type { OutgoingMail } from './connectors/mail.js';

export interface DraftDeps {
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

export function mailCardText(m: OutgoingMail): string {
  const body = m.body.length > 3000 ? `${m.body.slice(0, 3000)}\n…(${m.body.length - 3000} more characters)` : m.body;
  return `✉️ *Draft*\nTo: ${m.to.join(', ')}${m.cc?.length ? `\nCc: ${m.cc.join(', ')}` : ''}\nSubject: ${m.subject}\n\n${body}`;
}
const mailButtons = (id: number): Button[][] => [[
  { text: '📤 Send', data: `dr:${id}:s` }, { text: '✏️ Edit', data: `dr:${id}:e` }, { text: '🗑 Discard', data: `dr:${id}:d` },
]];

/** Show a draft card. Returns its id, or null when no chat is wired up. */
export async function proposeMail(m: OutgoingMail): Promise<number | null> {
  if (!deps) return null;
  // A newer draft to the same people about the same thing replaces the old card.
  const key = (x: OutgoingMail) => `${[...x.to].sort().join(',')}|${x.subject.replace(/^(re|aw|fwd?|wg):\s*/i, '').toLowerCase()}`;
  const open = db().prepare("SELECT id FROM cards WHERE status IN ('open', 'editing') AND created_at > ?").all(Date.now() - 7 * 86_400_000) as Array<{ id: number }>;
  for (const { id } of open) {
    const c = getCard(id);
    if (c?.payload.kind === 'mail' && key(c.payload.mail) === key(m)) {
      setStatus(id, 'replaced');
      if (c.messageId) await deps.edit(c.messageId, `${mailCardText(c.payload.mail)}\n\n_Replaced by a newer draft below._`).catch(() => {});
    }
  }
  const info = db().prepare('INSERT INTO cards (payload, created_at) VALUES (?, ?)').run(JSON.stringify({ kind: 'mail', mail: m } satisfies MailPayload), Date.now());
  const id = Number(info.lastInsertRowid);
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
  return `📅 *Invite* — ${p.title} (${p.minutes} min)\nWith: ${p.to.join(', ')}${p.location ? `\nWhere: ${p.location}` : ''}${p.note ? `\n\n${p.note}` : ''}\n\nPick a time — I send the invitation and add it to your calendar:`;
}

export async function proposeInvite(p: Omit<InvitePayload, 'kind'>): Promise<number | null> {
  if (!deps) return null;
  const info = db().prepare('INSERT INTO cards (payload, created_at) VALUES (?, ?)').run(JSON.stringify({ kind: 'invite', ...p } satisfies InvitePayload), Date.now());
  const id = Number(info.lastInsertRowid);
  const buttons: Button[][] = p.slots.map((s, i) => [{ text: `🕐 ${slotLabel(new Date(s))}`, data: `iv:${id}:${i}` }]);
  buttons.push([{ text: '❌ Cancel', data: `iv:${id}:x` }]);
  const messageId = await deps.sendButtons(inviteCardText(p), buttons);
  db().prepare('UPDATE cards SET message_id = ? WHERE id = ?').run(messageId, id);
  logAudit('invite_card', `#${id} to=${p.to.join(',')}`);
  return id;
}

// --- Buttons ----------------------------------------------------------------------

/** A tap on a draft or invite card. Returns the new card text (buttons gone). */
export async function handleCardButton(data: string): Promise<{ text: string; toast: string; buttons?: Button[][] }> {
  const m = /^(dr|iv):(\d{1,9}):([sedx0-2])$/.exec(data);
  const c = m ? getCard(Number(m[2])) : null;
  if (!m || !c || !deps) return { text: 'This card is no longer open.', toast: 'No longer open' };
  if (c.status !== 'open' && !(c.status === 'editing' && m[3] !== 'e')) {
    return { text: c.payload.kind === 'mail' ? `${mailCardText(c.payload.mail)}\n\n_(${c.status})_` : `${inviteCardText(c.payload)}\n\n_(${c.status})_`, toast: `Already ${c.status}` };
  }
  if (c.payload.kind === 'mail' && m[1] === 'dr') {
    const mail = c.payload.mail;
    if (m[3] === 'd') { setStatus(c.id, 'discarded'); logAudit('mail_discarded', `#${c.id}`); return { text: `🗑 Discarded: ${mail.subject}`, toast: 'Discarded' }; }
    if (m[3] === 'e') {
      setStatus(c.id, 'editing');
      return { text: `${mailCardText(mail)}\n\n✏️ _Tell me what to change — I'll show you a new draft._`, toast: 'Tell me what to change', buttons: mailButtons(c.id) };
    }
    if (!checkRateLimit('tool:send_mail', 20, 60 * 60_000)) return { text: mailCardText(mail), toast: 'Limit: 20 mails per hour — try later', buttons: mailButtons(c.id) };
    setStatus(c.id, 'sending');
    try {
      await deps.sendMail(mail);
    } catch (err) {
      setStatus(c.id, 'open');
      log.warn({ context: 'drafts', err: (err as Error).message }, 'Send failed');
      return { text: `${mailCardText(mail)}\n\n⚠️ Not sent: ${(err as Error).message.slice(0, 150)}`, toast: 'Not sent', buttons: mailButtons(c.id) };
    }
    setStatus(c.id, 'sent');
    logAudit('mail_sent', `to=${mail.to.join(',')} subject=${mail.subject.slice(0, 80)}`);
    return { text: `✅ Sent to ${mail.to.join(', ')}: ${mail.subject}`, toast: 'Sent' };
  }
  if (c.payload.kind === 'invite' && m[1] === 'iv') {
    const p = c.payload;
    if (m[3] === 'x') { setStatus(c.id, 'cancelled'); return { text: `❌ No invite sent: ${p.title}`, toast: 'Cancelled' }; }
    const slot = p.slots[Number(m[3])];
    if (!slot) return { text: inviteCardText(p), toast: 'Unknown slot' };
    if (!checkRateLimit('tool:send_mail', 20, 60 * 60_000)) return { text: inviteCardText(p), toast: 'Limit: 20 mails per hour — try later' };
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
      return { text: `${inviteCardText(p)}\n\n⚠️ Not sent: ${(err as Error).message.slice(0, 150)}`, toast: 'Not sent' };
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
