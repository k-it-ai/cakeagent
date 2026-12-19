import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { initDb, closeDb, getDb } from '../src/store.js';
import { initVaultWithKey, vaultSet, vaultGet, vaultList, vaultDelete, validateAddress } from '../src/vault.js';
import { parseIcsEvents, icsDate, buildEventIcs } from '../src/connectors/calendar.js';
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
