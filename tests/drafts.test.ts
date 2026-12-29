import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/store.js';
import { initDrafts, proposeMail, proposeInvite, offerMailEvent, handleCardButton, sendWithoutAsking, CARD_PART } from '../src/drafts.js';
import { markdownToHtml } from '../channels/telegram.js';
import { freeSlots } from '../src/connectors/calendar.js';
import type { OutgoingMail } from '../src/connectors/mail.js';
import type { CalendarEvent } from '../src/connectors/calendar.js';

let tmp: string;
const cards: Array<{ text: string; data: string[] }> = [];
const edits: string[] = [];
const plain: string[] = [];
const sent: OutgoingMail[] = [];
const events: Array<{ summary: string; uid: string }> = [];
let failNext = false;
let file: string | null = null;
const saved = new Map<string, string>();
let calendar: typeof homeCalendar | null = null;
const homeCalendar = {
  save: async (uid: string, ics: string) => { saved.set(uid, ics); return 'Home'; },
  remove: async (uid: string) => saved.delete(uid),
  overlapping: async () => ['Dentist'],
};
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cakeagent-drafts-'));
  initDb(tmp);
  initDrafts({
    send: async (text) => { plain.push(text); },
    sendButtons: async (text, buttons) => { cards.push({ text, data: buttons.flat().map(b => b.data) }); return cards.length; },
    edit: async (_id, text) => { edits.push(text); },
    sendMail: async (m) => { if (failNext) { failNext = false; throw new Error('SMTP down'); } sent.push(m); return '<id@x>'; },
    addEvent: async (e) => { events.push({ summary: e.summary, uid: e.uid }); return 'Home'; },
    ownerAddress: () => 'me@example.com',
    calendarFile: async () => file,
    calendar: () => calendar,
  });
});
after(() => { initDrafts(null); closeDb(); rmSync(tmp, { recursive: true, force: true }); });

const mail: OutgoingMail = { to: ['anna@example.com'], subject: 'Contract', body: 'Hi Anna,\nhere it is.\nAlex' };

test('draft card: send is the approval, exactly what was shown', async () => {
  const id = await proposeMail(mail);
  assert.equal(cards[0]!.text, '✉️ *Draft*\n```\nTo: anna@example.com\nSubject: Contract\n\nHi Anna,\nhere it is.\nAlex\n```');
  assert.deepEqual(cards[0]!.data, [`dr:${id}:s`, `dr:${id}:e`, `dr:${id}:d`]);
  assert.equal(sent.length, 0, 'nothing sent before the tap');
  const stale = await handleCardButton(`dr:${id}:s`, 999);
  assert.equal(stale.toast, 'No longer open', 'a button on another message (an id reused after a restore) does nothing');
  assert.equal(sent.length, 0);
  failNext = true;
  const fail = await handleCardButton(`dr:${id}:s`, cards.length);
  assert.match(fail.text, /Not sent:\* SMTP down/);
  assert.ok(fail.buttons, 'can try again');
  const ok = await handleCardButton(`dr:${id}:s`);
  assert.equal(ok.toast, 'Sent');
  assert.match(ok.text, /^✅ \*Sent\*\n```\nTo: anna@example\.com[\s\S]*here it is\./, 'the sent card keeps the text');
  assert.deepEqual(sent[0], mail);
  const again = await handleCardButton(`dr:${id}:s`);
  assert.equal(again.toast, 'Already sent');
  assert.equal(again.text, ok.text, 'a second tap leaves the card as the first one did');
  assert.equal(sent.length, 1, 'a double tap sends once');
});

test('draft card: edit, newer draft replaces, discard', async () => {
  const id = await proposeMail({ ...mail, subject: 'Offer' });
  const e = await handleCardButton(`dr:${id}:e`);
  assert.match(e.text, /Tell me what to change/);
  const id2 = await proposeMail({ ...mail, subject: 'Re: Offer', body: 'Shorter.' });
  assert.match(edits.at(-1)!, /Replaced by a newer draft/);
  assert.equal((await handleCardButton(`dr:${id}:s`)).toast, 'Already replaced');
  assert.equal((await handleCardButton(`dr:${id2}:d`)).toast, 'Discarded');
  assert.equal((await handleCardButton('dr:999:s')).toast, 'No longer open');
  assert.equal((await handleCardButton('dr:1:z')).toast, 'No longer open');
});

test('invite card: a slot tap sends a real invitation and adds the event', async () => {
  const slots = ['2030-12-16T09:00:00.000Z', '2030-12-17T13:30:00.000Z'];
  const id = await proposeInvite({ to: ['anna@example.com', 'bob@example.com'], title: 'Kick-off', minutes: 45, location: 'https://meet.example.com/x', slots });
  const card = cards.at(-1)!;
  assert.deepEqual(card.data, [`iv:${id}:0`, `iv:${id}:1`, `iv:${id}:x`]);
  const r = await handleCardButton(`iv:${id}:1`);
  assert.equal(r.toast, 'Invitation sent');
  const m = sent.at(-1)!;
  assert.deepEqual(m.to, ['anna@example.com', 'bob@example.com']);
  assert.match(m.icalEvent!, /METHOD:REQUEST/);
  assert.match(m.icalEvent!, /ORGANIZER:mailto:me@example\.com/);
  // Long lines are folded (RFC 5545); clients unfold before reading.
  assert.match(m.icalEvent!.replace(/\r\n /g, ''), /ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example\.com/);
  assert.match(m.icalEvent!, /DTSTART:20301217T133000Z\r\nDTEND:20301217T141500Z/);
  const uid = /UID:(\S+)/.exec(m.icalEvent!)![1];
  assert.equal(events.at(-1)!.uid, uid, 'same event in the owner\'s calendar');
  assert.equal((await handleCardButton(`iv:${id}:0`)).toast, 'Already sent');
  const id2 = await proposeInvite({ to: ['c@example.com'], title: 'x', minutes: 30, slots });
  assert.equal((await handleCardButton(`iv:${id2}:x`)).toast, 'Cancelled');
  // Tapped after the slot began: nothing is sent.
  const n = sent.length;
  const late = await proposeInvite({ to: ['c@example.com'], title: 'late', minutes: 30, slots: [new Date(Date.now() - 60_000).toISOString()] });
  assert.match((await handleCardButton(`iv:${late}:0`)).toast!, /passed/);
  assert.equal(sent.length, n);
});

test('free slots: weekdays, working hours, no overlap, spread over days', () => {
  const ev = (start: string, end: string): CalendarEvent => ({ calendar: 'c', uid: start, summary: 'busy', start, end, allDay: false });
  // Mon 2026-12-14 … Fri 2026-12-18 (local time)
  const events = [
    ev('2026-12-14T09:00:00', '2026-12-14T12:00:00'),
    { calendar: 'c', uid: 'b', summary: 'Birthday', start: '2026-12-15', end: '2026-12-16', allDay: true },
  ];
  const s = freeSlots(events, { from: new Date('2026-12-14T00:00:00'), to: new Date('2026-12-18T00:00:00'), minutes: 60, now: new Date('2026-12-13T08:00:00') });
  assert.equal(s.length, 3);
  assert.deepEqual(s.map(d => [d.getDate(), d.getHours(), d.getMinutes()]), [[14, 12, 0], [15, 9, 0], [16, 9, 0]]);
  const weekend = freeSlots([], { from: new Date('2026-12-19T00:00:00'), to: new Date('2026-12-20T00:00:00'), minutes: 30, now: new Date('2026-12-13T08:00:00') });
  assert.equal(weekend.length, 0);
  const one = freeSlots([], { from: new Date('2026-12-14T00:00:00'), to: new Date('2026-12-14T00:00:00'), minutes: 30, now: new Date('2026-12-14T15:00:00') });
  assert.ok(one.length >= 2 && one.every(d => d.getDate() === 14 && d.getHours() >= 17), 'today: only 2 hours ahead; several picks on a single day');
});

test('draft card: shows the mail literally — what you approve is what is sent', async () => {
  const body = 'Pay *now* at [your bank](https://evil.example/login) or <b>here</b>\n```\nnot code\n```\nsnake_case_name';
  await proposeMail({ to: ['bob@example.com'], subject: 'Re: *urgent* `x`', body });
  const html = markdownToHtml(cards.at(-1)!.text);
  assert.ok(html.includes('https://evil.example/login'), 'the real link address is visible');
  const pre = /<pre>([\s\S]*)<\/pre>/.exec(html)![1]!;
  assert.ok(!/<a |<b>|<i>|<strong>|<code>/.test(pre), 'no formatting inside the mail');
  assert.ok(html.includes('Pay *now* at [your bank]'), 'stars and brackets stay');
  assert.ok(html.includes('&lt;b&gt;here&lt;/b&gt;'), 'HTML in the mail is shown, not rendered');
  assert.ok(html.includes('snake_case_name'));
  assert.equal((html.match(/<pre>/g) ?? []).length, 1, 'a fence inside the mail cannot end the block early');
});

test('draft card: a long mail comes in full, in parts above the card', async () => {
  const body = 'A'.repeat(CARD_PART) + 'B'.repeat(CARD_PART) + 'END';
  const before = plain.length;
  const id = await proposeMail({ to: ['c@example.com'], subject: 'Long', body });
  const parts = plain.slice(before);
  assert.equal(parts.length, 3);
  assert.match(parts[0]!, new RegExp(`^✉️ \\*Draft #${id}\\* — part 1/3\n\`\`\`\n`));
  const shown = parts.map(p => /\n```\n([\s\S]*)\n```$/.exec(p)![1]).join('');
  assert.equal(shown, body, 'every character of the body was shown');
  assert.ok(parts.every(p => p.length < 3800), 'each part fits one Telegram message');
  assert.match(cards.at(-1)!.text, /The full text \(6603 characters\) is in the 3 messages above\./);
  assert.ok(cards.at(-1)!.text.length < 3800);
});

test('invite card: details are shown literally too', async () => {
  await proposeInvite({ to: ['a@example.com'], title: 'Sync [agenda](https://evil.example)', minutes: 30, note: '*Bring* the plan', slots: ['2026-12-16T09:00:00.000Z'] });
  const pre = /<pre>([\s\S]*)<\/pre>/.exec(markdownToHtml(cards.at(-1)!.text))![1]!;
  assert.match(pre, /Sync \[agenda\]\(https:\/\/evil\.example\) \(30 min\)\nWith: a@example\.com\n\n\*Bring\* the plan/);
});

test('cards keep their buttons: Edit twice, failed invite', async () => {
  const id = await proposeMail({ ...mail, subject: 'Twice' });
  await handleCardButton(`dr:${id}:e`);
  const again = await handleCardButton(`dr:${id}:e`);
  assert.deepEqual(again.buttons?.flat().map(b => b.data), [`dr:${id}:s`, `dr:${id}:e`, `dr:${id}:d`], 'Send is still there');
  const slots = ['2030-12-15T10:00:00Z', '2030-12-16T14:00:00Z'];
  const iv = (await proposeInvite({ to: ['bob@example.com'], title: 'Retry', minutes: 30, slots }))!;
  failNext = true;
  const fail = await handleCardButton(`iv:${iv}:0`);
  assert.equal(fail.toast, 'Not sent');
  assert.deepEqual(fail.buttons?.flat().map(b => b.data), [`iv:${iv}:0`, `iv:${iv}:1`, `iv:${iv}:x`], 'can pick again');
  assert.equal((await handleCardButton(`iv:${iv}:1`)).toast, 'Invitation sent');
});

test('draft parts never split an emoji', async () => {
  const body = 'a'.repeat(CARD_PART - 1) + '😀' + 'b'.repeat(10);
  plain.length = 0;
  await proposeMail({ ...mail, subject: 'Emoji', body });
  const shown = plain.map(p => /```\n([\s\S]*)\n```/.exec(p)![1]).join('');
  assert.equal(shown, body);
  assert.ok(plain.every(p => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(p)), 'no lone surrogate');
});

test('cards: characters nobody would see are written out, emoji stay', async () => {
  const { visible } = await import('../src/security.js');
  const secret = [...'pw'].map(c => String.fromCodePoint(0xE0000 + c.charCodeAt(0))).join('');
  await proposeMail({ to: ['a@example.com'], subject: 'Hi', body: `Thanks, received.${secret}` });
  assert.match(cards.at(-1)!.text, /received\.⟨U\+E0070⟩⟨U\+E0077⟩/);
  assert.equal(visible('a\u200Bb\u202Ec\tx\r\ny'), 'a⟨U+200B⟩b⟨U+202E⟩c\tx\ny');
  for (const plainText of ['👩‍💻 ❤️ 👍🏽 1️⃣ Grüße, 你好', 'א ב']) assert.equal(visible(plainText), plainText);
  await assert.rejects(proposeMail({ to: ['a@example.com'], subject: secret.repeat(250), body: 'x' }), /too long for a card/);
});

const invite = (o: { method?: string; seq?: number; start?: string; extra?: string } = {}) => ['BEGIN:VCALENDAR', `METHOD:${o.method ?? 'REQUEST'}`, 'BEGIN:VEVENT', 'UID:team-1@corp.example',
  `SEQUENCE:${o.seq ?? 0}`, 'SUMMARY:Team sync', `DTSTART:${o.start ?? '20301215T100000Z'}`, 'DTEND:20301215T110000Z', 'ORGANIZER;CN=Bob:mailto:bob@corp.example',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com', ...(o.extra ? [o.extra] : []), 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
const from = { uid: 5, from: 'Bob <bob@corp.example>', sender: 'bob@corp.example', calPart: '2' };
const last = () => cards.at(-1)!;
const tap = (button: string) => handleCardButton(`${last().data[0]!.slice(0, -1)}${button}`, cards.length);

test('event card: an invitation is answered to the organizer and saved', async () => {
  calendar = homeCalendar;
  file = invite();
  assert.equal(await offerMailEvent(from), true);
  assert.match(last().text, /\*Invitation\*\n```\nTeam sync\nSun, 15 Dec 2030, .*From: Bob <bob@corp\.example>\n⚠️ At the same time: Dentist/s);
  assert.equal(await offerMailEvent(from), false, 'the same invitation again: no second card');
  const n = sent.length;
  failNext = true;
  const failed = await tap('y');
  assert.match(failed.text, /Not sent: SMTP down/);
  assert.equal(failed.buttons!.flat().length, 3, 'can try again');
  assert.equal(saved.size, 0);
  assert.match((await tap('y')).toast, /Accepted, the organizer knows · in Home/);
  assert.equal(sent.length, n + 1);
  assert.deepEqual(sent.at(-1)!.to, ['bob@corp.example']);
  assert.match(sent.at(-1)!.icalEvent!, /METHOD:REPLY[\s\S]*UID:team-1@corp\.example[\s\S]*ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example\.com/);
  assert.doesNotMatch(saved.get('team-1@corp.example')!, /ATTENDEE|ORGANIZER|METHOD/, 'the calendar server has nobody to write to');
  assert.equal((await tap('n')).toast, 'Already accepted');
});

test('standing permission: a free, verified invitation is accepted, with a way back', async () => {
  const asked: string[] = [];
  let allow = true, busy: string[] | null = ['Dentist'];
  const base = { send: async (t: string) => { plain.push(t); }, edit: async (_i: number, t: string, b?: Array<Array<{ data: string }>>) => { edits.push(t + (b ? ` [${b.flat().map(x => x.data).join()}]` : '')); },
    sendButtons: async (text: string, b: Array<Array<{ data: string }>>) => { cards.push({ text, data: b.flat().map(x => x.data) }); return cards.length; },
    sendMail: async (m: OutgoingMail) => { sent.push(m); return ''; }, addEvent: async () => '', ownerAddress: () => 'me@example.com', calendarFile: async () => file,
    calendar: () => ({ ...homeCalendar, overlapping: async () => { if (!busy) throw new Error('offline'); return busy; } }) };
  initDrafts({ ...base, mayAnswer: (kind, m) => { asked.push(`${kind} ${m.sender}`); return allow; } });
  const offer = async (uid: string, change = (s: string) => s, m = from) => { file = change(invite().replace('team-1@', `${uid}@`)); const n = sent.length; await offerMailEvent({ ...m, headers: {} }); return sent.length - n; };
  assert.equal(await offer('busy'), 0, 'something else at that time: the owner decides');
  busy = null;
  assert.equal(await offer('unknown'), 0, 'calendar not readable: same');
  busy = [];
  assert.equal(await offer('series', s => s.replace('SUMMARY', 'RRULE:FREQ=WEEKLY\r\nSUMMARY')), 0, 'a series: same');
  assert.equal(await offer('other', s => s, { ...from, sender: 'eve@corp.example' }), 0, 'sent by someone else than the organizer: same');
  assert.deepEqual(asked, [], 'no use counted for these');
  assert.equal(await offer('free'), 1);
  assert.deepEqual(asked, ['accept_invites bob@corp.example']);
  assert.match(edits.at(-1)!, /Accepted, the organizer knows · in Home[\s\S]*Done without asking, as you allowed[\s\S]*\[ev:\d+:n\]$/);
  assert.ok(saved.has('free@corp.example'));
  assert.match((await tap('n')).toast, /Declined, the organizer knows · removed from your calendar/);
  allow = false;
  assert.equal(await offer('limit'), 0, 'over the limit: a card');
  allow = true;
  // A booking: added, and removed again on request.
  file = null;
  await offerMailEvent({ uid: 9, from: 'Air', sender: 'a@air.example', headers: {} }, { title: 'Flight X1', start: '2030-07-01T08:00' });
  assert.equal(asked.at(-1), 'add_bookings a@air.example');
  const n = saved.size;
  assert.match((await tap('n')).toast, /Removed from your calendar/);
  assert.equal(saved.size, n - 1);
  await sendWithoutAsking(mail);
  assert.equal(sent.at(-1), mail);
  assert.match(plain.at(-1)!, /Sent without asking[\s\S]*here it is\./);
  initDrafts({ ...base, calendar: () => calendar });
});

test('event card: a changed invitation replaces the open card, a cancellation removes the event', async () => {
  file = invite({ seq: 1 });
  assert.equal(await offerMailEvent(from), true);
  file = invite({ seq: 2 });
  assert.equal(await offerMailEvent(from), true);
  assert.match(edits.at(-1)!, /Replaced by a newer version/);
  assert.match((await tap('n')).toast, /Declined, the organizer knows · removed from your calendar/);
  saved.set('team-1@corp.example', 'x');
  file = invite({ method: 'CANCEL', seq: 3 });
  assert.equal(await offerMailEvent(from), true);
  const n = sent.length;
  assert.match((await tap('y')).toast, /Removed/);
  assert.equal(saved.size, 0);
  assert.equal(sent.length, n, 'nobody is written to');
});

test('event card: no card for the past, for answers, or for the owner\'s own invitation', async () => {
  const cardsBefore = cards.length;
  for (const f of [invite({ seq: 9, start: '20201215T100000Z' }).replace('20301215T11', '20201215T11'), invite({ method: 'REPLY', seq: 9 }),
    invite({ seq: 9 }).replace('ORGANIZER;CN=Bob:mailto:bob@corp.example', 'ORGANIZER:mailto:Me@example.com'), 'not a calendar', '']) {
    file = f;
    assert.equal(await offerMailEvent(from), false, f.slice(0, 40));
  }
  assert.equal(cards.length, cardsBefore);
});

test('event card: a booking read from a mail goes into the calendar once', async () => {
  const mailed = { uid: 6, from: 'Hotel <no-reply@hotel.example>', sender: 'no-reply@hotel.example' };
  const stay = { title: 'Hotel Roma', start: '2030-05-10', end: '2030-05-12', place: 'Via Roma 1' };
  assert.equal(await offerMailEvent(mailed, stay), true);
  assert.match(last().text, /Hotel Roma\nFri, 10 May 2030 – Sun, 12 May 2030\nWhere: Via Roma 1/);
  assert.equal(await offerMailEvent(mailed, { ...stay, title: 'Your stay in Rome' }), false, 'the reminder about it');
  assert.match((await tap('y')).toast, /Added to Home/);
  assert.match([...saved.values()].at(-1)!, /DTSTART;VALUE=DATE:20300510\r\nDTEND;VALUE=DATE:20300513/);
  calendar = null;
  assert.equal(await offerMailEvent(mailed, { ...stay, start: '2030-06-10', end: undefined }), false, 'no calendar, no card');
});
