import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/store.js';
import { initDrafts, proposeMail, proposeInvite, handleCardButton } from '../src/drafts.js';
import { buildEventIcs, freeSlots } from '../src/connectors/calendar.js';
import type { OutgoingMail } from '../src/connectors/mail.js';
import type { CalendarEvent } from '../src/connectors/calendar.js';

let tmp: string;
const cards: Array<{ text: string; data: string[] }> = [];
const edits: string[] = [];
const sent: OutgoingMail[] = [];
const events: Array<{ summary: string; uid: string }> = [];
let failNext = false;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cakeagent-drafts-'));
  initDb(tmp);
  initDrafts({
    sendButtons: async (text, buttons) => { cards.push({ text, data: buttons.flat().map(b => b.data) }); return cards.length; },
    edit: async (_id, text) => { edits.push(text); },
    sendMail: async (m) => { if (failNext) { failNext = false; throw new Error('SMTP down'); } sent.push(m); return '<id@x>'; },
    addEvent: async (e) => { events.push({ summary: e.summary, uid: e.uid }); return 'Home'; },
    ownerAddress: () => 'me@example.com',
    buildIcs: buildEventIcs,
  });
});
after(() => { initDrafts(null); closeDb(); rmSync(tmp, { recursive: true, force: true }); });

const mail: OutgoingMail = { to: ['anna@example.com'], subject: 'Contract', body: 'Hi Anna,\nhere it is.\nAlex' };

test('draft card: send is the approval, exactly what was shown', async () => {
  const id = await proposeMail(mail);
  assert.match(cards[0]!.text, /✉️ \*Draft\*\nTo: anna@example\.com\nSubject: Contract\n\nHi Anna/);
  assert.deepEqual(cards[0]!.data, [`dr:${id}:s`, `dr:${id}:e`, `dr:${id}:d`]);
  assert.equal(sent.length, 0, 'nothing sent before the tap');
  failNext = true;
  const fail = await handleCardButton(`dr:${id}:s`);
  assert.match(fail.text, /Not sent: SMTP down/);
  assert.ok(fail.buttons, 'can try again');
  const ok = await handleCardButton(`dr:${id}:s`);
  assert.equal(ok.toast, 'Sent');
  assert.deepEqual(sent[0], mail);
  const again = await handleCardButton(`dr:${id}:s`);
  assert.equal(again.toast, 'Already sent');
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
  const slots = ['2026-12-16T09:00:00.000Z', '2026-12-17T13:30:00.000Z'];
  const id = await proposeInvite({ to: ['anna@example.com', 'bob@example.com'], title: 'Kick-off', minutes: 45, location: 'https://meet.example.com/x', slots });
  const card = cards.at(-1)!;
  assert.deepEqual(card.data, [`iv:${id}:0`, `iv:${id}:1`, `iv:${id}:x`]);
  const r = await handleCardButton(`iv:${id}:1`);
  assert.equal(r.toast, 'Invitation sent');
  const m = sent.at(-1)!;
  assert.deepEqual(m.to, ['anna@example.com', 'bob@example.com']);
  assert.match(m.icalEvent!, /METHOD:REQUEST/);
  assert.match(m.icalEvent!, /ORGANIZER:mailto:me@example\.com/);
  assert.match(m.icalEvent!, /ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example\.com/);
  assert.match(m.icalEvent!, /DTSTART:20261217T133000Z\r\nDTEND:20261217T141500Z/);
  const uid = /UID:(\S+)/.exec(m.icalEvent!)![1];
  assert.equal(events.at(-1)!.uid, uid, 'same event in the owner\'s calendar');
  assert.equal((await handleCardButton(`iv:${id}:0`)).toast, 'Already sent');
  const id2 = await proposeInvite({ to: ['c@example.com'], title: 'x', minutes: 30, slots });
  assert.equal((await handleCardButton(`iv:${id2}:x`)).toast, 'Cancelled');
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
