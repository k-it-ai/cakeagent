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

  assert.equal(await cal.testCalendarLogin(url, 'owner', 'pw-123'), 1);
  await assert.rejects(cal.testCalendarLogin(url, 'owner', 'wrong'));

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
});
