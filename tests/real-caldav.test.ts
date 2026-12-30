// Real CalDAV: a local Radicale server (python -m radicale). Skipped when
// Radicale is not available ($RADICALE_PYTHON_TEST or python3).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const py = process.env.RADICALE_PYTHON_TEST || 'python3';
const skip = spawnSync(py, ['-c', 'import radicale']).status !== 0 ? 'radicale not installed' : false;

const dir = mkdtempSync(join(tmpdir(), 'cake-real-caldav-'));
let server: ChildProcess | null = null;
after(() => { server?.kill(); });

const freePort = () => new Promise<number>(res => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });

async function startRadicale(): Promise<string> {
  const port = await freePort();
  writeFileSync(join(dir, 'users'), 'owner:pw-123\n');
  writeFileSync(join(dir, 'config'), `[server]\nhosts = 127.0.0.1:${port}\n[auth]\ntype = htpasswd\nhtpasswd_filename = ${join(dir, 'users')}\nhtpasswd_encryption = plain\n[storage]\nfilesystem_folder = ${join(dir, 'collections')}\n[logging]\nlevel = warning\n`);
  server = spawn(py, ['-m', 'radicale', '--config', join(dir, 'config')], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 50; i++) {
    try { await fetch(url); break; } catch { await new Promise(r => setTimeout(r, 200)); }
  }
  const auth = { Authorization: `Basic ${Buffer.from('owner:pw-123').toString('base64')}` };
  const mk = await fetch(`${url}owner/personal/`, {
    method: 'MKCALENDAR', headers: { ...auth, 'Content-Type': 'application/xml' },
    body: '<?xml version="1.0"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:displayname>Personal</D:displayname></D:prop></D:set></C:mkcalendar>',
  });
  assert.equal(mk.status, 201);
  return url;
}

test('caldav: login test, add events, list them, free slots skip busy times, reminders', { skip }, async () => {
  const url = await startRadicale();
  process.env.CALDAV_URL = url;
  process.env.CALDAV_USERNAME = 'owner';
  process.env.CALDAV_PASSWORD = 'pw-123';
  const { initDb } = await import('../src/store.js');
  initDb(dir);
  const cal = await import('../src/connectors/calendar.js');
  const { testDav } = await import('../src/connectors/setup.js');

  assert.equal(await testDav('caldav', url, 'owner', 'pw-123'), 1);
  await assert.rejects(testDav('caldav', url, 'owner', 'wrong'));

  // Next Monday 10:00–11:00 local time is busy; a title with ICS special characters.
  const monday = new Date(); monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7));
  const busyStart = new Date(monday); busyStart.setHours(10);
  const busyEnd = new Date(monday); busyEnd.setHours(11);
  const where = await cal.addEvent({ summary: 'Dentist; Dr. Weber, room 2\nbring card', start: busyStart, end: busyEnd, location: 'Main St. 1' });
  assert.equal(where, 'Personal');
  await cal.addEvent({ summary: 'Birthday Anna', start: monday, end: new Date(monday.getTime() + 86_400_000), allDay: true });

  const dayEnd = new Date(monday.getTime() + 86_400_000);
  const events = await cal.listEvents(monday.toISOString(), dayEnd.toISOString());
  const dentist = events.find(e => e.summary.startsWith('Dentist'));
  assert.ok(dentist, JSON.stringify(events));
  assert.equal(dentist!.summary, 'Dentist; Dr. Weber, room 2\nbring card', 'escaping round-trips');
  assert.equal(dentist!.location, 'Main St. 1');
  assert.equal(Date.parse(dentist!.start), busyStart.getTime());
  assert.ok(events.some(e => e.allDay && e.summary === 'Birthday Anna'));

  // The agent's tool: the end of an all-day event is its last day.
  const { connectorTools } = await import('../src/connectors/tools.js');
  const { createRunState } = await import('../src/types.js');
  const add = connectorTools({ state: createRunState(), dataDir: dir, isAllowedOutboundFile: () => ({ ok: false, reason: '' }) }).find(t => t.name === 'calendar_add')!;
  const addAllDay = async (args: Record<string, unknown>) => ((await add.handler(args, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  assert.equal(await addAllDay({ title: 'Rome', start: '2027-06-04', end: '2027-06-08' }), 'Added to Personal.');
  assert.equal(await addAllDay({ title: 'Holiday', start: '2027-06-10', end: '2027-06-10' }), 'Added to Personal.');
  assert.match(await addAllDay({ title: 'Odd', start: '2027-06-10', end: '2027-06-09' }), /Invalid end/);
  const june = await cal.listEvents('2027-06-01T00:00:00Z', '2027-06-30T00:00:00Z');
  assert.deepEqual(june.map(e => [e.summary, e.start, e.end]), [['Rome', '2027-06-04', '2027-06-09'], ['Holiday', '2027-06-10', '2027-06-11']]);

  const slots = cal.freeSlots(events, { from: monday, to: monday, minutes: 60, count: 20, now: new Date(monday.getTime() - 86_400_000) });
  assert.ok(slots.length > 0);
  assert.ok(slots.every(s => s.getTime() + 3_600_000 <= busyStart.getTime() || s.getTime() >= busyEnd.getTime()), 'no slot overlaps the dentist');
  assert.ok(slots.some(s => s.getHours() === 9), 'the all-day birthday does not block the day');

  // Reminder about an hour before; only once.
  const { checkCalendar } = await import('../src/watchers.js');
  const sent: string[] = [];
  const deps = { send: async (t: string) => { sent.push(t); }, isPaused: () => false };
  const at = new Date(busyStart.getTime() - 40 * 60_000);
  assert.equal(await checkCalendar(deps, at), 1);
  assert.equal(await checkCalendar(deps, at), 0);
  assert.match(sent[0]!, /In 40 min: Dentist/);

  // An accepted invitation: saved, changed and removed by its uid; repeats count when looking for clashes.
  const stamp = (d: Date) => d.toISOString().replace(/[-:]|\.\d+/g, '');
  const file = (title: string, extra = '') => cal.parseMailedEvent(['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:invite/1@corp.example', `SUMMARY:${title}`,
    `DTSTART:${stamp(busyStart)}`, `DTEND:${stamp(busyEnd)}`, ...(extra ? [extra] : []), 'ORGANIZER:mailto:bob@corp.example', 'ATTENDEE:mailto:owner@example.test', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))!;
  assert.deepEqual(await cal.overlapping(busyStart.getTime() + 60_000, busyEnd.getTime(), 'invite/1@corp.example'), ['Dentist; Dr. Weber, room 2\nbring card']);
  assert.equal(await cal.saveIcs('invite/1@corp.example', file('Sync').ics), 'Personal');
  await cal.saveIcs('invite/1@corp.example', file('Sync, moved', 'RRULE:FREQ=WEEKLY').ics);
  const titles = async () => (await cal.listEvents(monday.toISOString(), dayEnd.toISOString())).map(e => e.summary).filter(t => t.startsWith('Sync'));
  assert.deepEqual(await titles(), ['Sync, moved'], 'the newer version takes its place');
  assert.deepEqual(await cal.overlapping(busyStart.getTime(), busyEnd.getTime(), 'other').then(l => l.length), 2);
  assert.equal(await cal.removeIcs('invite/1@corp.example'), true);
  assert.equal(await cal.removeIcs('invite/1@corp.example'), false);
  assert.deepEqual(await titles(), []);

  // Who takes part: every guest of an event another app made, and those of our own invitations.
  await cal.saveIcs('guests-1', cal.buildEventIcs({ uid: 'guests-1', summary: 'Team', start: busyStart, end: busyEnd, invite: { organizer: 'bob@corp.example', attendees: ['owner@example.test', 'Anna@friends.test'] } }).replace(/METHOD:REQUEST\r\n/, ''));
  await cal.addEvent({ summary: 'Ours', start: busyStart, end: busyEnd, uid: 'guests-2', notes: 'Bring notes, ask help@zoom.example\nInvited: tom@friends.test, eva@friends.test' });
  const people = Object.fromEntries((await cal.listEvents(monday.toISOString(), dayEnd.toISOString())).map(e => [e.summary, e.people]));
  assert.deepEqual(people.Team, ['bob@corp.example', 'owner@example.test', 'anna@friends.test']);
  assert.deepEqual(people.Ours, ['tom@friends.test', 'eva@friends.test']);
  await cal.removeIcs('guests-1'); await cal.removeIcs('guests-2');

  // The address book on the same server.
  const base = new URL(url);
  const auth = { Authorization: `Basic ${Buffer.from('owner:pw-123').toString('base64')}` };
  const made = await fetch(new URL('/owner/people/', base), { method: 'MKCOL', headers: { ...auth, 'content-type': 'application/xml' },
    body: '<?xml version="1.0"?><mkcol xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><set><prop><resourcetype><collection/><C:addressbook/></resourcetype><displayname>People</displayname></prop></set></mkcol>' });
  assert.equal(made.status, 201);
  const put = await fetch(new URL('/owner/people/anna.vcf', base), { method: 'PUT', headers: { ...auth, 'content-type': 'text/vcard' },
    body: ['BEGIN:VCARD', 'VERSION:3.0', 'UID:anna', 'FN:Anna Müller', 'N:Müller;Anna;;;', 'EMAIL:anna@friends.test', 'BDAY:1990-05-04', 'END:VCARD', ''].join('\r\n') });
  assert.equal(put.status, 201);
  assert.equal(await testDav('carddav', url, 'owner', 'pw-123'), 1);
  await assert.rejects(testDav('carddav', url, 'owner', 'wrong'));
  Object.assign(process.env, { CARDDAV_URL: url, CARDDAV_USERNAME: 'owner', CARDDAV_PASSWORD: 'pw-123' });
  const { listContacts, searchContacts } = await import('../src/connectors/contacts.js');
  assert.deepEqual(searchContacts(await listContacts(), 'mueller')[0]?.emails, ['anna@friends.test']);
  assert.equal(await testDav('caldav', url, 'owner', 'pw-123'), 1, 'an address book is not a calendar');
});
