// Calendar over CalDAV (iCloud, Fastmail, Nextcloud, …). Google Calendar
// needs OAuth and is connected through its MCP server instead.

import { DAVClient } from 'tsdav';
import type { DAVCalendar } from 'tsdav';
import { randomUUID } from 'node:crypto';
import { configValue } from '../secrets.js';

export interface CalendarEvent {
  calendar: string;
  uid: string;
  summary: string;
  start: string; // ISO, or YYYY-MM-DD for all-day
  end?: string;
  allDay: boolean;
  location?: string;
}

export function calendarConfigured(env = process.env): boolean {
  return !!(configValue('CALDAV_URL', env) && configValue('CALDAV_USERNAME', env) && configValue('CALDAV_PASSWORD', env));
}

async function login(serverUrl: string, username: string, password: string): Promise<DAVClient> {
  const c = new DAVClient({ serverUrl, credentials: { username, password }, authMethod: 'Basic', defaultAccountType: 'caldav' });
  await c.login();
  return c;
}

/** Log in once to check URL and password (used by the chat setup). */
export async function testCalendarLogin(url: string, username: string, password: string): Promise<number> {
  return (await (await login(url, username, password)).fetchCalendars()).filter(isEventCalendar).length;
}

let cached: { client: DAVClient; at: number; calendars?: DAVCalendar[] } | null = null;

/** Drop the cached client after the settings change. */
export function resetCalendarClient(): void { cached = null; }

async function client(): Promise<DAVClient> {
  if (cached && Date.now() - cached.at < 30 * 60_000) return cached.client;
  const url = configValue('CALDAV_URL') ?? '';
  // Set by hand in .env it was never checked; plain http would show the password to the network.
  if (!/^(?:https:\/\/|http:\/\/(?:127\.0\.0\.1|localhost)[:/])/.test(url)) throw new Error('CALDAV_URL must start with https://');
  const c = await login(url, configValue('CALDAV_USERNAME') ?? '', configValue('CALDAV_PASSWORD') ?? '');
  cached = { client: c, at: Date.now() };
  return c;
}

/** The event calendars, discovered once per client (30 min) instead of on every lookup. */
async function eventCalendars(c: DAVClient): Promise<DAVCalendar[]> {
  if (cached?.client === c && cached.calendars) return cached.calendars;
  const cals = (await c.fetchCalendars()).filter(isEventCalendar);
  if (cached?.client === c) cached.calendars = cals;
  return cals;
}

function isEventCalendar(cal: DAVCalendar): boolean {
  const comps = cal.components ?? [];
  return comps.length === 0 || comps.includes('VEVENT');
}

function calName(cal: DAVCalendar): string {
  return typeof cal.displayName === 'string' ? cal.displayName : cal.url;
}

/** Unfold lines (RFC 5545 §3.1) and return the property lines of each VEVENT. */
export function parseIcsEvents(ics: string): Array<Record<string, { value: string; params: string }>> {
  const lines = ics.replace(/(?:\r\n|\r|\n)[ \t]/g, '').split(/\r\n|\r|\n/);
  const events: Array<Record<string, { value: string; params: string }>> = [];
  let cur: Record<string, { value: string; params: string }> | null = null;
  let depth = 0; // skip nested VALARM
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = {}; depth = 0; continue; }
    if (line === 'END:VEVENT') { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    if (line.startsWith('BEGIN:')) { depth++; continue; }
    if (line.startsWith('END:')) { depth--; continue; }
    if (depth > 0) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const head = line.slice(0, colon);
    const semi = head.indexOf(';');
    const name = (semi < 0 ? head : head.slice(0, semi)).toUpperCase();
    if (!(name in cur)) cur[name] = { value: unescapeText(line.slice(colon + 1)), params: semi < 0 ? '' : head.slice(semi + 1) };
  }
  return events;
}

function unescapeText(v: string): string {
  return v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
}

function escapeText(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
}

/** ICS date → ISO string. Floating/TZID times are reported as local wall time. */
export function icsDate(value: string, params: string): { iso: string; allDay: boolean } {
  if (/VALUE=DATE(;|$)/i.test(params) || /^\d{8}$/.test(value)) {
    return { iso: `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`, allDay: true };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!m) return { iso: value, allDay: false };
  const [, y, mo, d, h, mi, s, z] = m;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}${z ? 'Z' : ''}`;
  const tz = /TZID=([^;]+)/i.exec(params)?.[1];
  return { iso: tz && !z ? `${iso} (${tz})` : iso, allDay: false };
}

export async function listEvents(fromIso: string, toIso: string): Promise<CalendarEvent[]> {
  const c = await client();
  const out: CalendarEvent[] = [];
  const cals = await eventCalendars(c);
  const fetched = await Promise.all(cals.map(cal => c.fetchCalendarObjects({ calendar: cal, timeRange: { start: fromIso, end: toIso }, expand: true })));
  for (const [i, objs] of fetched.entries()) {
    const cal = cals[i]!;
    for (const o of objs) {
      for (const ev of parseIcsEvents(String(o.data ?? ''))) {
        if (!ev.DTSTART) continue;
        const start = icsDate(ev.DTSTART.value, ev.DTSTART.params);
        const end = ev.DTEND ? icsDate(ev.DTEND.value, ev.DTEND.params) : undefined;
        out.push({
          calendar: calName(cal),
          uid: ev.UID?.value ?? '',
          summary: ev.SUMMARY?.value ?? '(no title)',
          start: start.iso,
          end: end?.iso,
          allDay: start.allDay,
          location: ev.LOCATION?.value,
        });
      }
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

function icsStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

export interface IcsEvent {
  summary: string; start: Date; end: Date; allDay?: boolean; location?: string; notes?: string; uid?: string;
  /** Invitation (iMIP): METHOD:REQUEST with organizer and attendees. */
  invite?: { organizer: string; attendees: string[] };
}

export function buildEventIcs(e: IcsEvent): string {
  const uid = e.uid ?? `${randomUUID()}@cakeagent`;
  const date = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
  const addr = (a: string) => a.replace(/[^\w.+@-]/g, '');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CakeAgent//EN', ...(e.invite ? ['METHOD:REQUEST'] : []), 'BEGIN:VEVENT',
    `UID:${uid}`, `DTSTAMP:${icsStamp(new Date())}`,
    e.allDay ? `DTSTART;VALUE=DATE:${date(e.start)}` : `DTSTART:${icsStamp(e.start)}`,
    e.allDay ? `DTEND;VALUE=DATE:${date(e.end)}` : `DTEND:${icsStamp(e.end)}`,
    `SUMMARY:${escapeText(e.summary)}`,
  ];
  if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
  if (e.notes) lines.push(`DESCRIPTION:${escapeText(e.notes)}`);
  if (e.invite) {
    lines.push('SEQUENCE:0', 'STATUS:CONFIRMED', `ORGANIZER:mailto:${addr(e.invite.organizer)}`);
    for (const a of e.invite.attendees) lines.push(`ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${addr(a)}`);
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

/** RFC 5545 §3.1: lines longer than 75 octets continue on the next line after a space (UTF-8 kept whole). */
function foldLine(line: string): string {
  const parts: string[] = [];
  let cur = '', size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf-8');
    if (size + n > (parts.length ? 74 : 75)) { parts.push(cur); cur = ''; size = 0; }
    cur += ch; size += n;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

/** Start/end of an event as epoch ms (TZID/floating times as local wall time). */
function eventRange(e: Pick<CalendarEvent, 'start' | 'end' | 'allDay'>): [number, number] | null {
  const p = (v: string) => Date.parse(e.allDay ? `${v}T00:00:00` : v.replace(/ \(.+\)$/, ''));
  const s = p(e.start);
  if (!Number.isFinite(s)) return null;
  const en = e.end ? p(e.end) : s + (e.allDay ? 86_400_000 : 3_600_000);
  return [s, Number.isFinite(en) && en > s ? en : s + 3_600_000];
}

/**
 * Free meeting slots: weekdays, between dayStart and dayEnd local time, on a
 * 30-minute grid, not overlapping timed events (all-day entries such as
 * birthdays do not block). Prefers one slot per day so the choice is real.
 */
export function freeSlots(events: CalendarEvent[], o: { from: Date; to: Date; minutes: number; count?: number; dayStart?: number; dayEnd?: number; now?: Date }): Date[] {
  const count = o.count ?? 3, dayStart = o.dayStart ?? 9, dayEnd = o.dayEnd ?? 18, len = o.minutes * 60_000;
  const busy = events.filter(e => !e.allDay).map(eventRange).filter((r): r is [number, number] => r !== null);
  const earliest = Math.max(o.from.getTime(), (o.now ?? new Date()).getTime() + 2 * 3_600_000);
  const perDay: Date[][] = [];
  for (let day = new Date(o.from); day <= o.to && perDay.length < 30; day.setDate(day.getDate() + 1)) {
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    const free: Date[] = [];
    for (let m = dayStart * 60; m + o.minutes <= dayEnd * 60; m += 30) {
      const s = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(m / 60), m % 60).getTime();
      if (s < earliest || s + len > o.to.getTime() + 86_400_000) continue;
      if (busy.some(([bs, be]) => s < be && s + len > bs)) continue;
      free.push(new Date(s));
    }
    if (free.length) perDay.push(free);
  }
  const out: Date[] = [];
  for (let round = 0; out.length < count && perDay.some(f => f.length > round); round++) {
    for (const f of perDay) {
      // Second pick on a day: the afternoon, not the next half hour.
      const pick = round === 0 ? f[0] : f[Math.min(f.length - 1, Math.floor(f.length / 2) + round - 1)];
      if (pick && !out.some(d => d.getTime() === pick.getTime())) out.push(pick);
      if (out.length >= count) break;
    }
  }
  return out.sort((a, b) => a.getTime() - b.getTime());
}

/** Add a personal event (no attendees: CalDAV servers would email invitations). */
export async function addEvent(e: Omit<IcsEvent, 'invite'> & { calendar?: string }): Promise<string> {
  const c = await client();
  const cals = await eventCalendars(c);
  const cal = (e.calendar && cals.find(x => calName(x).toLowerCase() === e.calendar!.toLowerCase())) || cals[0];
  if (!cal) throw new Error('No calendar found');
  const uid = e.uid ?? `${randomUUID()}@cakeagent`;
  const res = await c.createCalendarObject({ calendar: cal, filename: `${uid.split('@')[0]}.ics`, iCalString: buildEventIcs({ ...e, uid }) });
  if (!res.ok) throw new Error(`Calendar server returned ${res.status}`);
  return calName(cal);
}
