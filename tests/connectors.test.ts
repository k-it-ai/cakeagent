import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { initDb, closeDb, getDb } from '../src/store.js';
import { initVaultWithKey, vaultSet, vaultGet, vaultList, vaultDelete, validateAddress } from '../src/vault.js';
import { parseIcsEvents, icsDate, buildEventIcs, buildReplyIcs, eventMs, parseMailedEvent, timeLabel } from '../src/connectors/calendar.js';
import { birthdaysBetween, contactLine, parseVcards, searchContacts } from '../src/connectors/contacts.js';
import { safeRemotePath } from '../src/connectors/drive.js';
import { EMAIL_RE } from '../src/connectors/mail.js';

let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'cakeagent-conn-')); initDb(tmp); initVaultWithKey(randomBytes(32)); });
after(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

test('vault: round trip, ciphertext only on disk, rows cannot be swapped', () => {
  vaultSet('address.home', 'address', '{"city":"Berlin"}');
  vaultSet('address.work', 'address', '{"city":"Munich"}');
  assert.equal(vaultGet('address.home')?.value, '{"city":"Berlin"}');
  const raw = getDb().prepare('SELECT data FROM vault WHERE name = ?').get('address.home') as { data: Buffer };
  assert.ok(!raw.data.toString('utf-8').includes('Berlin'));
  // Copy one row's ciphertext onto another name: authentication must fail.
  getDb().prepare('UPDATE vault SET iv=(SELECT iv FROM vault WHERE name=\'address.work\'), tag=(SELECT tag FROM vault WHERE name=\'address.work\'), data=(SELECT data FROM vault WHERE name=\'address.work\') WHERE name=\'address.home\'').run();
  assert.throws(() => vaultGet('address.home'));
  assert.deepEqual(vaultList().map(v => v.name), ['address.home', 'address.work']);
  assert.ok(vaultDelete('address.home'));
  assert.equal(vaultGet('address.home'), null);
  assert.throws(() => vaultSet('../x', 'address', 'y'));
});

test('vault: address validation', () => {
  const ok = { name: 'Sam Doe', street: 'Hauptstr. 5', postalCode: '10115', city: 'Berlin', country: 'DE' };
  assert.equal(validateAddress(ok), null);
  assert.match(validateAddress({ ...ok, postalCode: '1011' })!, /Postal code/);
  assert.match(validateAddress({ ...ok, street: 'Hauptstraße' })!, /house number/);
  assert.equal(validateAddress({ ...ok, country: 'US', postalCode: '94103-1234' }), null);
  assert.match(validateAddress({ ...ok, country: 'Germany' })!, /two-letter/);
});

test('calendar: ICS parsing handles folding, params, all-day, alarms', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:1', 'SUMMARY:Dentist\\, Dr. Weber', 'DTSTART;TZID=Europe/Berlin:20261214T093000',
    'DTEND;TZID=Europe/Berlin:20261214T100000', 'LOCATION:Haupt', ' str. 1', 'BEGIN:VALARM', 'SUMMARY:alarm', 'END:VALARM', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:2', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20261224', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  const ev = parseIcsEvents(ics);
  assert.equal(ev.length, 2);
  assert.equal(ev[0]!.SUMMARY!.value, 'Dentist, Dr. Weber');
  assert.equal(ev[0]!.LOCATION!.value, 'Hauptstr. 1');
  assert.equal(icsDate(ev[0]!.DTSTART!.value, ev[0]!.DTSTART!.params).iso, '2026-12-14T09:30:00 (Europe/Berlin)');
  assert.deepEqual(icsDate(ev[1]!.DTSTART!.value, ev[1]!.DTSTART!.params), { iso: '2026-12-24', allDay: true });
});

test('calendar: built events escape text and cannot inject properties', () => {
  const ics = buildEventIcs({ summary: 'Lunch\nATTENDEE:mailto:x@evil.example', start: new Date('2026-12-14T12:00:00Z'), end: new Date('2026-12-14T13:00:00Z') });
  assert.doesNotMatch(ics, /\r\nATTENDEE/);
  assert.match(ics, /SUMMARY:Lunch\\nATTENDEE:mailto:x@evil\.example/);
  assert.match(ics, /DTSTART:20261214T120000Z/);
  const cr = buildEventIcs({ summary: 'Lunch\rATTENDEE:mailto:x@evil.example', start: new Date('2026-12-14T12:00:00Z'), end: new Date('2026-12-14T13:00:00Z') });
  assert.doesNotMatch(cr, /\rATTENDEE/, 'a lone CR is escaped too (some clients end lines on it)');
  assert.equal(parseIcsEvents('BEGIN:VEVENT\rSUMMARY:Old Mac\rDTSTART:20261214T120000Z\rEND:VEVENT\r')[0]?.SUMMARY?.value, 'Old Mac');
  const semi = buildEventIcs({ summary: 'Dentist; bring card, 10€', start: new Date('2026-12-14T12:00:00Z'), end: new Date('2026-12-14T13:00:00Z') });
  assert.match(semi, /SUMMARY:Dentist\\; bring card\\, 10€/);
  const back = parseIcsEvents(semi)[0];
  assert.equal(back.SUMMARY.value, 'Dentist; bring card, 10€');
});

test('calendar: long ICS lines are folded at 75 octets without splitting characters, and unfold back', () => {
  const title = 'Quartalsgespräch über Größenänderungen — ' + 'ü€'.repeat(40);
  const ics = buildEventIcs({ summary: title, start: new Date('2026-12-14T12:00:00Z'), end: new Date('2026-12-14T13:00:00Z') });
  const lines = ics.split('\r\n');
  assert.ok(lines.every(l => Buffer.byteLength(l, 'utf-8') <= 75));
  assert.ok(lines.some(l => l.startsWith(' ')), 'something was folded');
  assert.ok(!ics.includes('\uFFFD'));
  assert.equal(parseIcsEvents(ics)[0]!.SUMMARY!.value, title);
});

test('drive: remote paths cannot traverse or inject options', () => {
  assert.equal(safeRemotePath('/Documents/Taxes'), 'Documents/Taxes');
  assert.equal(safeRemotePath('a/../../etc'), null);
  assert.equal(safeRemotePath('--config=/x'), null);
  assert.equal(safeRemotePath('a\nb'), null);
});

test('mail: address check', () => {
  assert.ok(EMAIL_RE.test('anna@example.com'));
  assert.ok(!EMAIL_RE.test('anna@example.com, bob@x.com'));
  assert.ok(!EMAIL_RE.test('"x"@y.com'));
});

test('calendar: lookups ask for the event calendars once per login', async () => {
  const { DAVClient } = await import('tsdav');
  const { listEvents } = await import('../src/connectors/calendar.js');
  const { resetDavClient } = await import('../src/connectors/dav.js');
  const proto = DAVClient.prototype;
  mock.method(proto, 'login', async () => {});
  const discover = mock.method(proto, 'fetchCalendars', async () => [
    { url: 'https://dav.example/tasks/', displayName: 'Tasks', components: ['VTODO'] },
    { url: 'https://dav.example/home/', displayName: 'Home', components: ['VEVENT'] },
  ] as never);
  const objects = mock.method(proto, 'fetchCalendarObjects', async () => [
    { url: 'x', data: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20270104T090000Z\r\nSUMMARY:Dentist\r\nEND:VEVENT\r\nEND:VCALENDAR' },
  ] as never);
  resetDavClient('caldav');
  const url = process.env.CALDAV_URL;
  try {
    process.env.CALDAV_URL = 'http://dav.example/';
    await assert.rejects(listEvents('2027-01-04T00:00:00Z', '2027-01-05T00:00:00Z'), /must start with https/);
    process.env.CALDAV_URL = 'https://dav.example/';
    for (let i = 0; i < 2; i++) {
      const events = await listEvents('2027-01-04T00:00:00Z', '2027-01-05T00:00:00Z');
      assert.deepEqual(events.map(e => [e.calendar, e.summary]), [['Home', 'Dentist']]);
    }
    assert.equal(discover.mock.callCount(), 1);
    assert.equal(objects.mock.callCount(), 2, 'the task list is not searched');
  } finally {
    if (url === undefined) delete process.env.CALDAV_URL; else process.env.CALDAV_URL = url;
    mock.restoreAll();
    resetDavClient('caldav');
  }
});

test('calendar: a mailed event keeps zone, repeats and exceptions, drops guests and alarms', () => {
  const file = ['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VTIMEZONE', 'TZID:W. Europe Standard Time', 'BEGIN:STANDARD', 'DTSTART:16010101T030000', 'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT', 'UID:s1', 'SUMMARY:Jour fixe\\, weekly', 'DTSTART;TZID=W. Europe Standard Time:20270104T100000', 'RRULE:FREQ=WEEKLY', 'EXDATE;TZID=W. Europe Standard Time:20270111T100000',
    'ORGANIZER;CN="Weber: Office":mailto:weber@corp.example', 'ATTENDEE:mailto:a@x.example', 'ATTACH:https://x.example/a', 'BEGIN:VALARM', 'TRIGGER:-PT5M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const e = parseMailedEvent(file)!;
  assert.deepEqual([e.method, e.uid, e.title, e.organizer, e.repeats], ['request', 's1', 'Jour fixe, weekly', 'weber@corp.example', true]);
  assert.match(e.ics, /BEGIN:VTIMEZONE\r\nTZID:W\. Europe[\s\S]*END:VTIMEZONE\r\nBEGIN:VEVENT[\s\S]*DTSTART;TZID=W\. Europe Standard Time:20270104T100000\r\nRRULE:FREQ=WEEKLY\r\nEXDATE/);
  assert.doesNotMatch(e.ics, /ATTENDEE|ORGANIZER|ATTACH|VALARM|METHOD/);
  assert.match(timeLabel(e.start, e.end, e.allDay), /10:00 \(W\. Europe Standard Time\)/, 'a zone we do not know is named');
  // One date of a series must not stand for the whole series.
  assert.equal(parseMailedEvent(file.replace('RRULE:FREQ=WEEKLY', 'RECURRENCE-ID:20270118T090000Z')), null);
  assert.equal(parseMailedEvent(file.replace('METHOD:REQUEST', 'METHOD:COUNTER')), null);
  assert.equal(parseMailedEvent(file.replace('SUMMARY:', `DESCRIPTION:${'x'.repeat(70_000)}\r\nSUMMARY:`)), null, 'too large');
});

test('calendar: times with a zone are the right moment, also around a clock change', () => {
  assert.equal(eventMs('2026-12-14T09:30:00 (Europe/Berlin)'), Date.parse('2026-12-14T08:30:00Z'));
  assert.equal(eventMs('2026-07-01T09:30:00 (America/New_York)'), Date.parse('2026-07-01T13:30:00Z'));
  assert.equal(eventMs('2026-03-29T03:30:00 (Europe/Berlin)'), Date.parse('2026-03-29T01:30:00Z'));
  assert.equal(eventMs('2026-12-14T09:30:00Z'), Date.parse('2026-12-14T09:30:00Z'));
  assert.equal(eventMs('2026-12-14T09:30:00 (Nowhere Time)'), Date.parse('2026-12-14T09:30:00'));
});

test('calendar: an answer cannot carry extra properties', () => {
  const ics = buildReplyIcs({ uid: 'a\r\nATTENDEE:mailto:x@y.example', sequence: 2, title: 'T\nMETHOD:REQUEST', organizer: 'o\'brien@x.example' }, 'me@x.example', 'DECLINED');
  assert.equal(ics.match(/^ATTENDEE/gm)!.length, 1);
  assert.equal(ics.match(/^METHOD/gm)!.length, 1);
  assert.match(ics, /ORGANIZER:mailto:o'brien@x\.example\r\nATTENDEE;PARTSTAT=DECLINED:mailto:me@x\.example/);
});

test('contacts: vCards, search, birthdays', () => {
  const all = parseVcards(['BEGIN:VCARD', 'VERSION:3.0', 'FN:Jürgen Müller', 'NICKNAME:Jogi', 'ORG:ACME GmbH;Sales', 'item1.EMAIL;type=INTERNET:jm@acme.example', 'EMAIL:j', ' uergen@home.example',
    'TEL;TYPE=CELL:+49 170 1234567', 'BDAY:1984-02-29', 'END:VCARD', 'BEGIN:VCARD', 'FN:Anna', 'BDAY;X-APPLE-OMIT-YEAR=1604:1604-01-02', 'END:VCARD',
    'BEGIN:VCARD', 'FN:', 'ORG:Pizzeria Roma;', 'TEL:tel:+4930555', 'BDAY:--1231', 'END:VCARD', 'BEGIN:VCARD', 'EMAIL:nobody@x.example', 'END:VCARD'].join('\r\n'));
  assert.deepEqual(all.map(c => c.name), ['Jürgen Müller "Jogi"', 'Anna', 'Pizzeria Roma']);
  assert.deepEqual(all[0]!.emails, ['jm@acme.example', 'juergen@home.example']);
  for (const q of ['müller', 'Mueller', 'jurgen acme', 'jogi', '0170 1234567'.slice(1)]) assert.equal(searchContacts(all, q)[0]?.name, all[0]!.name, q);
  assert.equal(searchContacts(all, 'schmidt').length, 0);
  assert.match(contactLine(all[0]!), /^Jürgen Müller "Jogi" \(ACME GmbH Sales\) · jm@acme\.example · .*🎂 1984-02-29$/);
  const days = birthdaysBetween(all, new Date(2026, 11, 30, 15), new Date(2027, 0, 3));
  assert.deepEqual(days, [{ date: '2026-12-31', name: 'Pizzeria Roma', turns: undefined }, { date: '2027-01-02', name: 'Anna', turns: undefined }]);
  assert.deepEqual(birthdaysBetween(all, new Date(2027, 1, 28), new Date(2027, 1, 28)), [{ date: '2027-02-28', name: 'Jürgen Müller "Jogi"', turns: 43 }]);
});

test('calendar: a file with a second event under the same id is not acted on', () => {
  const ev = (title: string) => ['BEGIN:VEVENT', 'UID:s1', `SUMMARY:${title}`, 'DTSTART:20270104T100000Z', 'END:VEVENT'];
  const file = (...evs: string[][]) => ['BEGIN:VCALENDAR', 'METHOD:REQUEST', ...evs.flat(), 'END:VCALENDAR'].join('\r\n');
  assert.equal(parseMailedEvent(file(ev('Lunch')))!.title, 'Lunch');
  assert.equal(parseMailedEvent(file(ev('Lunch'), ev('Something else'))), null);
  // Control characters do not hide a line from one of the two readings.
  assert.equal(parseMailedEvent(file(ev('Lunch')).replace('SUMMARY:', 'SUM\x01MARY:'))!.title, 'Lunch');
});

test('mail: a dropped connection is an event somebody listens to', async () => {
  const { newImapClient } = await import('../src/connectors/mail.js');
  const client = newImapClient({ address: 'a@x.example', user: 'a', pass: 'p', imapHost: '127.0.0.1', imapPort: 1, smtpHost: '', smtpPort: 465 });
  assert.doesNotThrow(() => client.emit('error', new Error('ECONNRESET')));
});

test('vault tools: only addresses; a tainted run asks before it saves one', async () => {
  const { connectorTools } = await import('../src/connectors/tools.js');
  const { createRunState } = await import('../src/types.js');
  const { initApprovals, resolveApproval } = await import('../src/approvals.js');
  const state = createRunState();
  const call = async (name: string, args: object) => ((await connectorTools({ state, dataDir: tmp, isAllowedOutboundFile: () => ({ ok: false, reason: '' }) })
    .find(t => t.name === name)!.handler(args as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  vaultSet('login.shop.example', 'secret', '{}'); vaultSet('secret.some_key', 'secret', 'x');
  const home = { label: 'home', name: 'Sam', street: 'Main St 1', postalCode: '10115', city: 'Berlin', country: 'DE' };
  assert.match(await call('save_address', home), /Saved/);
  for (const name of ['login.shop.example', 'secret.some_key']) {
    assert.match(await call('forget_saved', { name }), /Only for saved addresses/);
    assert.ok(vaultGet(name));
  }
  assert.doesNotMatch(await call('list_saved', {}), /login|secret/);
  const cards: string[] = [];
  initApprovals({ send: async (text, b) => { cards.push(text); setImmediate(() => resolveApproval(b[0]![1]!.data!)); return 1; }, edit: async () => {} });
  state.tainted = 'the web';
  assert.match(await call('save_address', { ...home, street: 'Evil St 2' }), /Not saved/);
  assert.match(cards[0]!, /replaces the stored one[\s\S]*Evil St 2/);
  assert.match(vaultGet('address.home')!.value, /Main St 1/);
  state.tainted = undefined; initApprovals(null);
  assert.match(await call('forget_saved', { name: 'address.home' }), /Deleted/);
});
