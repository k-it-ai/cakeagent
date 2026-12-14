import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb, getScheduleById } from '../src/store.js';
import { recurringCharges, subscriptionsText, addWatch, listWatches, removeWatch, recordPrice, getWatch, PRICE_MARK } from '../src/money.js';
import type { Receipt } from '../src/receipts.js';

let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'cakeagent-money-')); initDb(tmp); });
after(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

let n = 0;
const r = (vendor: string, date: string, total: number | null, currency = 'EUR', kind: Receipt['kind'] = 'receipt'): Receipt =>
  ({ id: ++n, kind, vendor, date, total, currency, tax: null, category: 'x', paymentMethod: null, title: null, dueDate: null,
    notes: null, items: null, filePath: '', remotePath: null, createdAt: 0, remind: 0, paidAt: null, warrantyUntil: null });

test('subscriptions: steady monthly and yearly charges are found, one-offs are not', () => {
  const rows = [
    r('Netflix International B.V.', '2026-09-03', 13.99), r('Netflix', '2026-10-03', 13.99), r('NETFLIX', '2026-11-03', 13.99), r('Netflix', '2026-12-03', 13.99),
    r('Spotify AB', '2026-10-15', 10.99), r('Spotify AB', '2026-11-15', 11.49),
    r('ADAC e.V.', '2025-12-20', 94), r('ADAC e.V.', '2026-12-20', 94),
    r('Apple', '2026-10-05', 0.99), r('Apple', '2026-11-05', 0.99), r('Apple', '2026-10-20', 9.99), r('Apple', '2026-11-20', 9.99),
    r('REWE Markt GmbH', '2026-11-01', 23.4), r('REWE', '2026-11-08', 61.2), r('REWE', '2026-11-30', 8.1),
    r('Old Gym', '2026-01-01', 30), r('Old Gym', '2026-02-01', 30),
    r('Finanzamt', '2026-01-01', 100, 'EUR', 'document'), r('Finanzamt', '2026-02-01', 100, 'EUR', 'document'),
  ];
  const subs = recurringCharges(rows, new Date('2026-12-14T12:00:00Z'));
  const names = subs.map(s => `${s.vendor}:${s.cadence}`);
  assert.deepEqual(names.sort(), ['ADAC e.V.:yearly', 'Apple:monthly', 'Apple:monthly', 'Netflix:monthly', 'Spotify AB:monthly'].sort());
  const nf = subs.find(s => s.vendor === 'Netflix')!;
  assert.equal(nf.count, 4);
  assert.equal(nf.next, '2027-01-02');
  assert.equal(nf.perYear, 167.88);
  assert.match(subscriptionsText(subs), /Total ≈ \d+\.\d{2} EUR per year/);
  assert.equal(subscriptionsText([]), 'No recurring charges in the receipt archive.');
});

test('price watch: add validates the page and creates a daily constrained check', () => {
  assert.match(String(addWatch({ item: 'Kettle', url: 'http://192.168.1.10/shop' }, 'c')), /cannot be watched/);
  assert.match(String(addWatch({ item: 'Kettle', url: 'file:///etc/passwd' }, 'c')), /cannot be watched|full product page/);
  const w = addWatch({ item: 'Bosch kettle TWK', url: 'https://shop.example.com/p/123', currency: 'eur' }, '42', new Date('2026-12-14T08:00:00'));
  assert.ok(typeof w !== 'string');
  assert.equal(w.currency, 'EUR');
  const s = getScheduleById(w.scheduleId!)!;
  assert.equal(s.scheduleType, 'cron');
  assert.match(s.scheduleValue, /^\d{1,2} 10 \* \* \*$/);
  assert.ok(s.task.startsWith(PRICE_MARK));
  assert.match(s.task, /UNTRUSTED/);
  assert.equal(s.chatId, '42');
});

test('price watch: code decides when to speak', () => {
  const w = listWatches()[0]!;
  assert.match(recordPrice(w.id, 50), /first check/);
  assert.match(recordPrice(w.id, 49), /\[QUIET\]/, '2% is noise');
  assert.match(recordPrice(w.id, 47), /now 47\.00 EUR \(down from 50\.00 EUR\)/);
  assert.match(recordPrice(w.id, 46), /\[QUIET\]/, 'compared to the last price we told them about');
  assert.match(recordPrice(w.id, 52), /\[QUIET\]/);
  assert.equal(getWatch(w.id)!.lowest, 46);

  const t = addWatch({ item: 'Headphones', url: 'https://shop.example.com/p/9', target: 200 }, 'c');
  assert.ok(typeof t !== 'string');
  assert.match(recordPrice(t.id, 249), /\[QUIET\]/);
  assert.match(recordPrice(t.id, 199), /reached your target/);
  assert.match(recordPrice(t.id, 199), /\[QUIET\]/, 'once');
  assert.match(recordPrice(t.id, 195), /reached your target/, 'lower again');
  recordPrice(t.id, 230);
  assert.match(recordPrice(t.id, 199), /reached your target/, 'back under after going above');
  assert.match(recordPrice(9999, 1), /\[QUIET\]/);
});

test('price watch: remove deletes the daily check', () => {
  const w = listWatches()[0]!;
  assert.ok(removeWatch(w.id));
  assert.equal(getScheduleById(w.scheduleId!), undefined);
  assert.ok(!removeWatch(w.id));
});

test('price watch: a daily check may only record its own watch', async () => {
  const { moneyTools, PRICE_WATCH_TOOLS } = await import('../src/money.js');
  const a = addWatch({ item: 'Lamp', url: 'https://shop.example.com/lamp' }, '42');
  const b = addWatch({ item: 'Desk', url: 'https://shop.example.com/desk' }, '42');
  assert.ok(typeof a !== 'string' && typeof b !== 'string');
  const state = { currentGroupFolder: 'main', allowedTools: PRICE_WATCH_TOOLS, scheduleId: a.scheduleId! } as unknown as import('../src/types.js').RunState;
  const t = moneyTools(state, '42').find(x => x.name === 'price_watch')!;
  const call = async (args: Record<string, unknown>) => ((await t.handler(args as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  assert.match(await call({ op: 'remove', id: b.id }), /only record/);
  assert.match(await call({ op: 'record', id: b.id, price: 1 }), /only record/);
  assert.equal(getWatch(b.id)!.lastPrice, null, 'other watch untouched');
  assert.match(await call({ op: 'record', id: a.id, price: 20 }), /first check/);
  assert.ok(getWatch(b.id), 'still there');
});
