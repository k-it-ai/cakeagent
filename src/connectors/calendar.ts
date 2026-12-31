// Calendar over CalDAV (iCloud, Fastmail, Nextcloud, …). Google Calendar
// needs OAuth and is connected through its MCP server instead.

import type { DAVCalendar, DAVClient } from 'tsdav';
import { createHash, randomUUID } from 'node:crypto';
import { davClient, davConfigured, textLines, unescapeText } from './dav.js';
import type { TextLine } from './dav.js';
import { EMAIL_RE } from './mail.js';

export interface CalendarEvent {
  calendar: string;
  uid: string;
  summary: string;
  start: string; // ISO, or YYYY-MM-DD for all-day
  end?: string;
  allDay: boolean;
  location?: string;
  /** Mail addresses of the organizer and the guests, if any (the owner's included). */
  people?: string[];
}

export const calendarConfigured = (env = process.env) => davConfigured('caldav', env);

const found = new WeakMap<DAVClient, DAVCalendar[]>();

/** The event calendars, looked up once per login instead of on every call. */
export async function eventCalendars(c: DAVClient): Promise<DAVCalendar[]> {
  const cals = found.get(c) ?? (await c.fetchCalendars()).filter(isEventCalendar);
  found.set(c, cals);
  return cals;
}

function isEventCalendar(cal: DAVCalendar): boolean {
  const comps = cal.components ?? [];
  return comps.length === 0 || comps.includes('VEVENT');
}

function calName(cal: DAVCalendar): string {
  return typeof cal.displayName === 'string' ? cal.displayName : cal.url;
}

/** The properties of each VEVENT; of a repeated one only the first, but every ATTENDEE, one per line. */
export function parseIcsEvents(ics: string): Array<Record<string, { value: string; params: string }>> {
  return eventLines(textLines(ics)).map(lines => {
    const ev: Record<string, { value: string; params: string }> = {};
    for (const l of lines) {
      const same = ev[l.name];
      if (!same) ev[l.name] = { value: unescapeText(l.value), params: l.params };
      else if (l.name === 'ATTENDEE') same.value += `\n${unescapeText(l.value)}`;
    }
    return ev;
  });
}

/** The lines of each VEVENT without nested parts (VALARM). */
function eventLines(lines: TextLine[]): TextLine[][] {
  const events: TextLine[][] = [];
  let cur: TextLine[] | null = null;
  let depth = 0;
  for (const l of lines) {
    if (l.name === 'BEGIN' && l.value === 'VEVENT') { cur = []; depth = 0; }
    else if (l.name === 'END' && l.value === 'VEVENT') { if (cur) events.push(cur); cur = null; }
    else if (l.name === 'BEGIN') depth++;
    else if (l.name === 'END') depth--;
    else if (cur && depth === 0) cur.push(l);
  }
  return events;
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

/**
 * An event time as epoch ms (NaN if unusable): "…Z", a date, or a wall time
 * with its zone, "2026-12-14T09:30:00 (Europe/Berlin)". A zone this system
 * does not know (Outlook's "W. Europe Standard Time") or none is read as local.
 */
export function eventMs(v: string): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return Date.parse(`${v}T00:00:00`);
  const [, wall = v, zone] = /^(\S+) \((.+)\)$/.exec(v) ?? [];
  if (zone) {
    try {
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
      const asUtc = Date.parse(`${wall}Z`);
      const offset = (t: number) => {
        const p = Object.fromEntries(fmt.formatToParts(t).map(x => [x.type, Number(x.value)]));
        return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second) - t;
      };
      // Twice: the first guess may lie on the other side of a clock change.
      return asUtc - offset(asUtc - offset(asUtc));
    } catch { /* unknown zone */ }
  }
  return Date.parse(wall);
}

/** "Mon, 4 Jan 2027, 10:00 – 11:00" in local time; an ICS all-day end is the day after. */
export function timeLabel(start: string, end: string | undefined, allDay: boolean): string {
  const day = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const time = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const s = eventMs(start);
  const e = end === undefined ? NaN : eventMs(end) - (allDay ? 43_200_000 : 0);
  const sameDay = !(e > s) || day(e) === day(s);
  if (allDay) return sameDay ? day(s) : `${day(s)} – ${day(e)}`;
  const zone = / \((.+)\)$/.exec(start)?.[1];
  let unknown = '';
  if (zone) try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { unknown = ` (${zone.slice(0, 60)})`; }
  return `${day(s)}, ${time(s)}${e > s ? ` – ${sameDay ? '' : `${day(e)}, `}${time(e)}` : ''}${unknown}`;
}

const peopleIn = (...parts: Array<string | undefined>) =>
  [...new Set(parts.join('\n').toLowerCase().match(/[^\s:<>(),;"@]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? [])].slice(0, 10);

export async function listEvents(fromIso: string, toIso: string): Promise<CalendarEvent[]> {
  const c = await davClient('caldav');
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
        // Our own invitations keep the guests as a line in the notes.
        const invited = /^Invited: (.+)$/m.exec(ev.DESCRIPTION?.value ?? '')?.[1];
        const people = peopleIn(ev.ORGANIZER?.value, ev.ATTENDEE?.value, invited);
        out.push({
          calendar: calName(cal),
          uid: ev.UID?.value ?? '',
          summary: ev.SUMMARY?.value ?? '(no title)',
          start: start.iso,
          end: end?.iso,
          allDay: start.allDay,
          location: ev.LOCATION?.value,
          ...(people.length ? { people } : {}),
        });
      }
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

function icsStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

interface IcsEvent {
  summary: string; start: Date; end: Date; allDay?: boolean; location?: string; notes?: string; uid?: string;
  /** Invitation (iMIP): METHOD:REQUEST with organizer and attendees. */
  invite?: { organizer: string; attendees: string[] };
}

const icsAddress = (a: string) => a.replace(/[\s<>(),;:"]/g, '');

export function buildEventIcs(e: IcsEvent): string {
  const uid = e.uid ?? `${randomUUID()}@cakeagent`;
  const date = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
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
    lines.push('SEQUENCE:0', 'STATUS:CONFIRMED', `ORGANIZER:mailto:${icsAddress(e.invite.organizer)}`);
    for (const a of e.invite.attendees) lines.push(`ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${icsAddress(a)}`);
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

/** Start/end of an event as epoch ms. */
function eventRange(e: Pick<CalendarEvent, 'start' | 'end' | 'allDay'>): [number, number] | null {
  const s = eventMs(e.start);
  if (!Number.isFinite(s)) return null;
  const en = e.end ? eventMs(e.end) : s + (e.allDay ? 86_400_000 : 3_600_000);
  return [s, Number.isFinite(en) && en > s ? en : s + 3_600_000];
}

/**
 * Free meeting slots: weekdays, 9 to 18 local time, on a
 * 30-minute grid, not overlapping timed events (all-day entries such as
 * birthdays do not block). Prefers one slot per day so the choice is real.
 */
export function freeSlots(events: CalendarEvent[], o: { from: Date; to: Date; minutes: number; count?: number; now?: Date }): Date[] {
  const count = o.count ?? 3, len = o.minutes * 60_000;
  const busy = events.filter(e => !e.allDay).map(eventRange).filter((r): r is [number, number] => r !== null);
  const earliest = Math.max(o.from.getTime(), (o.now ?? new Date()).getTime() + 2 * 3_600_000);
  const perDay: Date[][] = [];
  for (let day = new Date(o.from); day <= o.to && perDay.length < 30; day.setDate(day.getDate() + 1)) {
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    const free: Date[] = [];
    for (let m = 9 * 60; m + o.minutes <= 18 * 60; m += 30) {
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
  const uid = e.uid ?? `${randomUUID()}@cakeagent`;
  return saveIcs(uid, buildEventIcs({ ...e, uid }), e.calendar);
}

// The file name follows from the event's uid, so an updated invitation
// replaces the event it changes and a cancelled one can be found again.
const objectUrl = (cal: DAVCalendar, uid: string) =>
  `${cal.url.replace(/\/?$/, '/')}${createHash('sha256').update(uid).digest('hex').slice(0, 32)}.ics`;

/** Create the event, or replace the one saved here under this uid. Returns the calendar's name. */
export async function saveIcs(uid: string, ics: string, calendar?: string): Promise<string> {
  const c = await davClient('caldav');
  const cals = await eventCalendars(c);
  const cal = (calendar && cals.find(x => calName(x).toLowerCase() === calendar.toLowerCase())) || cals[0];
  if (!cal) throw new Error('No calendar found');
  const res = await c.updateCalendarObject({ calendarObject: { url: objectUrl(cal, uid), data: ics, etag: '' } });
  if (!res.ok) throw new Error(`Calendar server returned ${res.status}`);
  return calName(cal);
}

/** Remove an event saved with saveIcs. False when there is none. */
export async function removeIcs(uid: string): Promise<boolean> {
  const c = await davClient('caldav');
  let removed = false;
  for (const cal of await eventCalendars(c)) {
    const res = await c.deleteCalendarObject({ calendarObject: { url: objectUrl(cal, uid), etag: '' } });
    if (!res.ok && res.status !== 404 && res.status !== 410) throw new Error(`Calendar server returned ${res.status}`);
    removed ||= res.ok;
  }
  return removed;
}

/** Titles of timed events that overlap this time (the event itself, by uid, left out). */
export async function overlapping(startMs: number, endMs: number, uid: string): Promise<string[]> {
  return (await listEvents(new Date(startMs).toISOString(), new Date(endMs).toISOString())).filter(e => {
    const r = e.allDay || e.uid === uid ? null : eventRange(e);
    return r !== null && r[0] < endMs && r[1] > startMs;
  }).map(e => e.summary);
}

// --- Events that arrive by mail (iMIP) ------------------------------------------

interface MailedEvent {
  /** request: an invitation, or a change of one. cancel: called off. publish: just an event, such as a train ticket. */
  method: 'request' | 'cancel' | 'publish';
  uid: string;
  sequence: number;
  organizer?: string;
  title: string;
  start: string;
  end?: string;
  allDay: boolean;
  repeats: boolean;
  location?: string;
  notes?: string;
  /** The event as it goes into the owner's calendar. */
  ics: string;
}

// Organizer and guests stay out: the calendar server would send its own answers
// to them. So do alarms and attachments. Zone, repeat rule and exceptions are
// kept as the sender wrote them.
const KEEP = /^(UID|DTSTAMP|DTSTART|DTEND|DURATION|RRULE|RDATE|EXDATE|SUMMARY|LOCATION|DESCRIPTION|STATUS|SEQUENCE|TRANSP|RECURRENCE-ID)$/;
const MAX_ICS = 64 * 1024;

/** Read a calendar file from a mail. Null when it is none we can act on (an answer, one date of a series). */
export function parseMailedEvent(text: string): MailedEvent | null {
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  const lines = textLines(text);
  const method = (lines.find(l => l.name === 'METHOD')?.value ?? 'PUBLISH').trim().toLowerCase();
  if (method !== 'request' && method !== 'cancel' && method !== 'publish') return null;
  const first = parseIcsEvents(text)[0];
  const uid = first?.UID?.value.slice(0, 500);
  // One date of a series: saving or removing it here would hit the whole series.
  if (!first?.DTSTART || !uid || first['RECURRENCE-ID']) return null;
  const start = icsDate(first.DTSTART.value, first.DTSTART.params);
  if (!Number.isFinite(eventMs(start.iso))) return null;
  let inZone = false;
  const zones = lines.filter(l => {
    if (l.name === 'BEGIN' && l.value === 'VTIMEZONE') inZone = true;
    const keep = inZone;
    if (l.name === 'END' && l.value === 'VTIMEZONE') inZone = false;
    return keep;
  });
  const events = eventLines(lines).filter(ev => ev.some(l => l.name === 'UID' && unescapeText(l.value).slice(0, 500) === uid));
  // The card shows one event, so only one may go into the calendar.
  if (events.length !== 1) return null;
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CakeAgent//EN',
    ...zones.map(l => l.raw),
    ...events.flatMap(ev => ['BEGIN:VEVENT', ...ev.filter(l => KEEP.test(l.name)).map(l => l.raw), 'END:VEVENT']),
    'END:VCALENDAR'].map(foldLine).join('\r\n') + '\r\n';
  if (ics.length > MAX_ICS) return null;
  const organizer = first.ORGANIZER?.value.replace(/^mailto:/i, '').trim();
  return {
    method, uid, sequence: Number(first.SEQUENCE?.value) || 0, organizer: organizer && EMAIL_RE.test(organizer) ? organizer : undefined,
    title: first.SUMMARY?.value || '(no title)', start: start.iso, allDay: start.allDay,
    end: first.DTEND ? icsDate(first.DTEND.value, first.DTEND.params).iso : undefined,
    repeats: !!(first.RRULE || first.RDATE), location: first.LOCATION?.value, notes: first.DESCRIPTION?.value, ics,
  };
}

/** The owner's answer to an invitation (iMIP METHOD:REPLY). */
export function buildReplyIcs(e: Pick<MailedEvent, 'uid' | 'sequence' | 'title'> & { organizer: string }, attendee: string, answer: 'ACCEPTED' | 'TENTATIVE' | 'DECLINED'): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CakeAgent//EN', 'METHOD:REPLY', 'BEGIN:VEVENT',
    `UID:${escapeText(e.uid)}`, `DTSTAMP:${icsStamp(new Date())}`, `SEQUENCE:${e.sequence}`, `SUMMARY:${escapeText(e.title)}`,
    `ORGANIZER:mailto:${icsAddress(e.organizer)}`, `ATTENDEE;PARTSTAT=${answer}:mailto:${icsAddress(attendee)}`,
    'END:VEVENT', 'END:VCALENDAR'].map(foldLine).join('\r\n') + '\r\n';
}
