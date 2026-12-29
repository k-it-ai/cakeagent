// Flight prices from the source, to hold against what a search portal says.
//
//  - Ryanair's own fare finder (no key): the airline's price, no markup.
//  - Aviasales (Travelpayouts Data API, free token "travelpayouts_token"):
//    prices other travellers found in the last days; covers routes from and
//    within Russia that Kiwi.com does not sell.
//
// Both answer from a server's address, unlike most booking sites. Nothing is
// booked here: the owner gets a link.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { oneLine, readLimited, safeFetch } from './security.js';
import { configValue } from './secrets.js';
import { isoDay, realDate } from './tasks.js';
import { toolText as text } from './types.js';

export interface FlightQuery { from: string; to: string; depart: string; return?: string; adults: number; currency: string }
type Get = (url: string, headers?: Record<string, string>) => Promise<unknown>;

const getJson: Get = async (url, headers) => {
  const res = await safeFetch(url, { headers: { accept: 'application/json', ...headers } });
  const body = (await readLimited(res, 1024 * 1024)).toString('utf-8');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(body) as unknown;
};

const str = (v: unknown, max = 40) => (typeof v === 'string' || typeof v === 'number' ? oneLine(String(v), max) : '');
const when = (v: unknown) => str(v, 16).replace('T', ' ');
const list = (v: unknown, key: string) => { const a = (v as Record<string, unknown> | null)?.[key]; return Array.isArray(a) ? a as Array<Record<string, any>> : []; }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The cheapest Ryanair fare of these days, for everyone together. */
export async function ryanairPrices(q: FlightQuery, get: Get = getJson): Promise<string> {
  // Without the length of stay it leaves out same-day returns.
  const nights = q.return ? String(Math.round((Date.parse(q.return) - Date.parse(q.depart)) / 86_400_000)) : '';
  const p = new URLSearchParams({
    departureAirportIataCode: q.from, arrivalAirportIataCode: q.to, adultPaxCount: String(q.adults), currency: q.currency, market: 'en-gb',
    outboundDepartureDateFrom: q.depart, outboundDepartureDateTo: q.depart,
    ...(q.return ? { inboundDepartureDateFrom: q.return, inboundDepartureDateTo: q.return, durationFrom: nights, durationTo: nights } : {}),
  });
  const fares = list(await get(`https://www.ryanair.com/api/farfnd/v4/${q.return ? 'roundTripFares' : 'oneWayFares'}?${p}`), 'fares');
  const leg = (f: Record<string, any> | undefined) => // eslint-disable-line @typescript-eslint/no-explicit-any
    (f ? `${str(f.flightNumber)} ${str(f.departureAirport?.iataCode)}→${str(f.arrivalAirport?.iataCode)} ${when(f.departureDate)}–${when(f.arrivalDate).slice(11)} ${str(f.price?.value)}` : '');
  if (!fares.length) return 'Ryanair: found no fare between these two airports on these days (it needs airport codes such as FCO or CIA, not the city code ROM). Sold out and not flown look the same here.';
  // It leaves the price empty in a currency it does not sell in (roubles).
  if (typeof fares[0]!.summary?.price?.value !== 'number') return q.currency === 'EUR' ? 'Ryanair: flies then, but gave no price.' : ryanairPrices({ ...q, currency: 'EUR' }, get);
  return fares.slice(0, 3).map(f => `Ryanair, its own price: ${str(f.summary?.price?.value)} ${str(f.summary?.price?.currencyCode, 3)} in total for ${q.adults} without bags — ` +
    [leg(f.outbound), leg(f.inbound)].filter(Boolean).join(' · ')).join('\n') + '\nBook: https://www.ryanair.com';
}

/** What Aviasales users found lately; the price is per person. */
export async function aviasalesPrices(q: FlightQuery, token: string, get: Get = getJson): Promise<string> {
  const p = new URLSearchParams({
    origin: q.from, destination: q.to, departure_at: q.depart, ...(q.return ? { return_at: q.return } : {}),
    one_way: String(!q.return), currency: q.currency.toLowerCase(), sorting: 'price', limit: '5',
  });
  const data = list(await get(`https://api.travelpayouts.com/aviasales/v3/prices_for_dates?${p}`, { 'x-access-token': token }), 'data');
  if (!data.length) return 'Aviasales: nobody searched this route for these days lately, so it knows no price. That does not mean there are no flights.';
  return data.slice(0, 5).map(d => `Aviasales, seen in the last days: ${str(d.price)} ${q.currency} per person — ${str(d.airline, 3)}${str(d.flight_number, 5)} ` +
    `${str(d.origin_airport ?? d.origin, 3)}→${str(d.destination_airport ?? d.destination, 3)} ${when(d.departure_at)}${d.return_at ? `, back ${when(d.return_at)}` : ''}, ${Number(d.transfers) || 0} stops` +
    (typeof d.link === 'string' && /^\/[\w/?=&%.-]{1,500}$/.test(d.link) ? ` https://www.aviasales.com${d.link}` : '')).join('\n');
}

/** `get` only for tests. */
export function travelTools(get: Get = getJson): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const iata = z.string().regex(/^[A-Za-z]{3}$/);
  return [
    tool(
      'flight_prices',
      'Flight prices from the source: Ryanair\'s own fare (compare it with what Kiwi.com or another portal asks for the same flight) and, when a ' +
      'travelpayouts_token is stored, recent Aviasales prices (also routes from and within Russia). One day per call. Finds no full timetable: use the Kiwi.com integration for that.',
      {
        from: iata.describe('Airport code, e.g. BER'), to: iata.describe('Airport code, e.g. FCO (Aviasales also takes city codes such as MOW)'),
        depart: z.string().describe('YYYY-MM-DD'), return: z.string().optional().describe('YYYY-MM-DD, for a round trip'),
        adults: z.number().int().min(1).max(9).optional(), currency: z.string().regex(/^[A-Za-z]{3}$/).optional().describe('Only if the owner wants another one: default EUR for Ryanair, RUB for Aviasales'),
      },
      async (a) => {
        if (!realDate(a.depart) || (a.return !== undefined && (!realDate(a.return) || a.return < a.depart))) return text('Dates must be YYYY-MM-DD, the return not before the departure.');
        if (a.depart < isoDay(new Date())) return text('That day is in the past.');
        const q: FlightQuery = { from: a.from.toUpperCase(), to: a.to.toUpperCase(), depart: a.depart, return: a.return, adults: a.adults ?? 1, currency: (a.currency ?? 'EUR').toUpperCase() };
        const token = configValue('TRAVELPAYOUTS_TOKEN');
        const failed = (who: string) => (err: unknown) => `${who}: could not be asked (${(err as Error).message.slice(0, 80)}).`;
        return text((await Promise.all([
          ryanairPrices(q, get).catch(failed('Ryanair')),
          token ? aviasalesPrices({ ...q, currency: a.currency ? q.currency : 'RUB' }, token, get).catch(failed('Aviasales')) : 'Aviasales: not set up (free token from travelpayouts.com, ask_secret "travelpayouts_token").',
        ])).join('\n'));
      },
    ),
  ];
}
