// The owner's address book over CardDAV (iCloud, Fastmail, Nextcloud, …):
// read only. Google contacts need OAuth and are connected as an integration.

import type { DAVClient } from 'tsdav';
import { davClient, davConfigured, textLines, unescapeText } from './dav.js';

export interface Contact {
  name: string;
  org?: string;
  emails: string[];
  phones: string[];
  birthday?: { month: number; day: number; year?: number };
}

export const contactsConfigured = (env = process.env) => davConfigured('carddav', env);

/** One contact per vCard; cards without a name and company are skipped. */
export function parseVcards(text: string): Contact[] {
  const out: Contact[] = [];
  let c: Contact | null = null;
  let nick = '';
  for (const { name: rawName, params, value } of textLines(text)) {
    const name = rawName.replace(/^.*\./, ''); // Apple groups lines: item1.EMAIL
    const v = unescapeText(value).trim();
    if (name === 'BEGIN' && /^vcard$/i.test(v)) { c = { name: '', emails: [], phones: [] }; nick = ''; continue; }
    if (!c) continue;
    if (name === 'END') {
      if (nick && c.name) c.name += ` "${nick}"`;
      c.name ||= nick || (c.org ?? '');
      if (c.name) out.push(c);
      c = null;
    } else if (name === 'FN') c.name = v;
    else if (name === 'NICKNAME') nick = v;
    else if (name === 'ORG') c.org = v.replace(/;+/g, ' ').trim() || undefined;
    else if (name === 'EMAIL' && v) c.emails.push(v);
    else if (name === 'TEL' && v) c.phones.push(v.replace(/^tel:/i, ''));
    else if (name === 'BDAY') {
      const m = /^(?:(\d{4})|--)-?(\d{2})-?(\d{2})/.exec(v);
      const month = Number(m?.[2]), day = Number(m?.[3]);
      // Apple writes a birthday without a year as 1604.
      const year = m?.[1] && m[1] !== '1604' && !params.includes(`OMIT-YEAR=${m[1]}`) ? Number(m[1]) : undefined;
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) c.birthday = { month, day, year };
    }
  }
  return out;
}

const books = new WeakMap<DAVClient, Promise<Contact[]>>();

/** All contacts, read once per login (30 min). */
export async function listContacts(): Promise<Contact[]> {
  const c = await davClient('carddav');
  let all = books.get(c);
  if (!all) {
    all = c.fetchAddressBooks().then(async found => {
      const cards = await Promise.all(found.map(addressBook => c.fetchVCards({ addressBook })));
      return cards.flat().flatMap(o => parseVcards(String(o.data ?? '')));
    });
    books.set(c, all);
    all.catch(() => books.delete(c));
  }
  return all;
}

/** "Müller", "Mueller" and "Muller" are the same here. */
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').replace(/([aou])e/g, '$1');

export function searchContacts(all: Contact[], query: string, limit = 10): Contact[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const digits = query.replace(/\D/g, '');
  return all.filter(c => {
    const hay = fold([c.name, c.org ?? '', ...c.emails].join(' '));
    return (words.length > 0 && words.every(w => hay.includes(w))) ||
      (digits.length >= 5 && c.phones.some(p => p.replace(/\D/g, '').includes(digits)));
  }).slice(0, limit);
}

const pad = (n: number) => String(n).padStart(2, '0');

export function contactLine(c: Contact): string {
  const b = c.birthday;
  return [c.org && c.org !== c.name ? `${c.name} (${c.org})` : c.name, ...c.emails, ...c.phones,
    ...(b ? [`🎂 ${b.year ? `${b.year}-` : ''}${pad(b.month)}-${pad(b.day)}`] : [])].join(' · ');
}

/** Birthdays on the days from…to (local days, both included), soonest first. */
export function birthdaysBetween(all: Contact[], from: Date, to: Date): Array<{ date: string; name: string; turns?: number }> {
  const out: Array<{ date: string; name: string; turns?: number }> = [];
  const first = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  for (const c of all) {
    if (!c.birthday) continue;
    const { month, day, year } = c.birthday;
    for (let y = first.getFullYear(); y <= to.getFullYear(); y++) {
      let d = new Date(y, month - 1, day);
      if (d.getMonth() !== month - 1) d = new Date(y, month, 0); // 29 February in other years: the 28th
      if (d >= first && d <= to) out.push({ date: `${y}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, name: c.name, turns: year && year < y ? y - year : undefined });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
