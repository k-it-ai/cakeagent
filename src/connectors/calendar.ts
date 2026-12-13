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

/** Log in once to check URL and password (used by the chat setup). */
export async function testCalendarLogin(url: string, username: string, password: string): Promise<number> {
  const c = new DAVClient({ serverUrl: url, credentials: { username, password }, authMethod: 'Basic', defaultAccountType: 'caldav' });
  await c.login();
  return (await c.fetchCalendars()).filter(isEventCalendar).length;
}

/** Drop the cached client after the settings change. */
export function resetCalendarClient(): void { cached = null; }

let cached: { client: DAVClient; at: number } | null = null;

async function client(): Promise<DAVClient> {
  if (cached && Date.now() - cached.at < 30 * 60_000) return cached.client;
  const c = new DAVClient({
    serverUrl: configValue('CALDAV_URL') ?? '',
    credentials: { username: configValue('CALDAV_USERNAME') ?? '', password: configValue('CALDAV_PASSWORD') ?? '' },
    authMethod: 'Basic',
    defaultAccountType: 'caldav',
  });
  await c.login();
  cached = { client: c, at: Date.now() };
  return c;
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
  const lines = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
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
  return v.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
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
  for (const cal of (await c.fetchCalendars()).filter(isEventCalendar)) {
    const objs = await c.fetchCalendarObjects({ calendar: cal, timeRange: { start: fromIso, end: toIso }, expand: true });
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

export function buildEventIcs(e: { summary: string; start: Date; end: Date; allDay?: boolean; location?: string; notes?: string; uid?: string }): string {
  const uid = e.uid ?? `${randomUUID()}@cakeagent`;
  const date = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CakeAgent//EN', 'BEGIN:VEVENT',
    `UID:${uid}`, `DTSTAMP:${icsStamp(new Date())}`,
    e.allDay ? `DTSTART;VALUE=DATE:${date(e.start)}` : `DTSTART:${icsStamp(e.start)}`,
    e.allDay ? `DTEND;VALUE=DATE:${date(e.end)}` : `DTEND:${icsStamp(e.end)}`,
    `SUMMARY:${escapeText(e.summary)}`,
  ];
  if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
  if (e.notes) lines.push(`DESCRIPTION:${escapeText(e.notes)}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

/** Add a personal event (no attendees: CalDAV servers would email invitations). */
export async function addEvent(e: { summary: string; start: Date; end: Date; allDay?: boolean; location?: string; notes?: string; calendar?: string }): Promise<string> {
  const c = await client();
  const cals = (await c.fetchCalendars()).filter(isEventCalendar);
  const cal = (e.calendar && cals.find(x => calName(x).toLowerCase() === e.calendar!.toLowerCase())) || cals[0];
  if (!cal) throw new Error('No calendar found');
  const uid = `${randomUUID()}@cakeagent`;
  const res = await c.createCalendarObject({ calendar: cal, filename: `${uid.split('@')[0]}.ics`, iCalString: buildEventIcs({ ...e, uid }) });
  if (!res.ok) throw new Error(`Calendar server returned ${res.status}`);
  return calName(cal);
}
