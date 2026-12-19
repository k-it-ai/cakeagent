import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/store.js';
import { fileReceipt, findDuplicate, listReceipts, totals, toCsv, deleteReceipt, receiptFileName } from '../src/receipts.js';

let tmp: string;
let src: string;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cakeagent-rcpt-'));
  initDb(tmp);
  src = join(tmp, 'photo.jpg');
  writeFileSync(src, 'jpeg');
});
after(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

test('receipts: file names are dated, readable and safe', () => {
  assert.equal(receiptFileName({ date: '2026-12-12', vendor: 'REWE Markt GmbH', total: 23.4, currency: 'EUR' }, '.jpg'),
    '2026-12-12_REWE-Markt-GmbH_23.40EUR.jpg');
  assert.equal(receiptFileName({ date: '2026-12-12', vendor: '../../etc/Café', total: null, currency: null }, '.pdf'),
    '2026-12-12_etc-Cafe.pdf');
});

test('receipts: filing archives the original and detects duplicates', () => {
  const r = fileReceipt(tmp, { kind: 'receipt', sourcePath: src, vendor: 'REWE', date: '2026-12-12', total: 23.45, currency: 'eur', category: 'groceries' });
  assert.ok(existsSync(r.filePath));
  assert.match(r.filePath, /receipts\/2026\/12\/2026-12-12_REWE_23\.45EUR\.jpg$/);
  assert.equal(r.currency, 'EUR');
  assert.equal(findDuplicate('rewe', '2026-12-12', 23.45)?.id, r.id);
  assert.equal(findDuplicate('rewe', '2026-12-12', 10), null);
  const r2 = fileReceipt(tmp, { kind: 'receipt', sourcePath: src, vendor: 'REWE', date: '2026-12-12', total: 23.45, currency: 'EUR', category: 'groceries' });
  assert.notEqual(r2.filePath, r.filePath, 'same name gets a suffix, never overwrites');
  fileReceipt(tmp, { kind: 'invoice', sourcePath: src, vendor: 'Deutsche Bahn', date: '2026-11-03', total: 89.9, currency: 'EUR', category: 'travel' });
  fileReceipt(tmp, { kind: 'document', sourcePath: src, vendor: 'Finanzamt', date: '2026-10-01', category: 'taxes', title: 'Tax assessment 2025', dueDate: '2026-11-01' });
});

test('receipts: list, totals, CSV export', () => {
  const dec = listReceipts({ from: '2026-12-01', to: '2026-12-31' });
  assert.equal(dec.length, 2);
  assert.match(totals(dec), /Total: 46\.90 EUR/);
  assert.equal(listReceipts({ kind: 'document' })[0]?.title, 'Tax assessment 2025');
  const csv = toCsv(listReceipts({}));
  assert.equal(csv.trim().split('\n').length, 5);
  assert.match(csv, /^id,kind,date,vendor/);
});

test('receipts: CSV neutralizes spreadsheet formulas', () => {
  fileReceipt(tmp, { kind: 'receipt', sourcePath: src, vendor: '=HYPERLINK("http://evil")', date: '2026-12-01', total: 1, currency: 'EUR', category: 'other' });
  const csv = toCsv(listReceipts({ vendor: 'hyperlink' }));
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  fileReceipt(tmp, { kind: 'receipt', sourcePath: src, vendor: 'Refundshop', date: '2026-12-02', total: -12.5, currency: 'EUR', category: 'other' });
  assert.match(toCsv(listReceipts({ vendor: 'refundshop' })), /,-12\.5,EUR,/, 'a refund stays a number');
});

test('receipts: delete removes the row and the local file', () => {
  const r = listReceipts({ vendor: 'bahn' })[0]!;
  assert.ok(deleteReceipt(r.id));
  assert.ok(!existsSync(r.filePath));
  assert.equal(deleteReceipt(r.id), null);
});

test('receipts: card buttons — remind, paid, task, warranty, undo', async () => {
  const { fileChecked, initReceiptCards, handleReceiptButton, addMonths, getReceipt } = await import('../src/receipts.js');
  const cards: Array<{ text: string; data: string[] }> = [];
  initReceiptCards(async (text, buttons) => { cards.push({ text, data: buttons.flat().map(b => b.data) }); });
  try {
    writeFileSync(src, 'pdf');
    const inv = fileChecked(tmp, { kind: 'invoice', sourcePath: src, vendor: 'Stadtwerke', date: '2026-12-01', total: 80, currency: 'EUR', category: 'utilities', dueDate: '2026-12-20' }, false);
    assert.ok(inv.ok && inv.carded);
    assert.match(inv.ok ? inv.message : '', /already got a card/);
    const id = inv.ok ? inv.receipt.id : 0;
    assert.deepEqual(cards[0]!.data, [`rc:${id}:r`, `rc:${id}:p`, `rc:${id}:t`, `rc:${id}:u`]);
    const r1 = handleReceiptButton(`rc:${id}:r`);
    assert.match(r1.text, /reminder the day before 2026-12-20/);
    const r2 = handleReceiptButton(`rc:${id}:p`);
    assert.match(r2.text, /✅ paid/);
    assert.deepEqual(r2.buttons!.flat().map(b => b.data), [`rc:${id}:u`], 'paid: no more reminder/paid buttons');

    const rec = fileChecked(tmp, { kind: 'receipt', sourcePath: src, vendor: 'MediaMarkt', date: '2026-02-29'.replace('29', '28'), total: 499, currency: 'EUR', category: 'shopping', title: 'Headphones' }, false);
    const rid = rec.ok ? rec.receipt.id : 0;
    assert.ok(cards.at(-1)!.data.includes(`rc:${rid}:w`));
    assert.match(handleReceiptButton(`rc:${rid}:w`).text, /warranty until 2028-02-28/);
    assert.match(handleReceiptButton(`rc:${rid}:u`).text, /Removed/);
    assert.equal(getReceipt(rid), null);
    assert.match(handleReceiptButton(`rc:${rid}:w`).text, /no longer/);
    assert.match(handleReceiptButton('rc:abc:w').text, /no longer/);
    assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
    assert.equal(addMonths('2024-02-29', 24), '2026-02-28');
  } finally {
    initReceiptCards(null);
  }
});

test('receipts: due reminder the day before (once), warranty note 30 days before the end', async () => {
  const { fileChecked, handleReceiptButton, receiptReminders } = await import('../src/receipts.js');
  writeFileSync(src, 'pdf');
  const inv = fileChecked(tmp, { kind: 'invoice', sourcePath: src, vendor: 'Telekom', date: '2027-03-01', total: 40, currency: 'EUR', category: 'utilities', dueDate: '2027-03-15' }, false);
  const id = inv.ok ? inv.receipt.id : 0;
  handleReceiptButton(`rc:${id}:r`);
  assert.equal(receiptReminders(new Date('2027-03-10T10:00:00')).length, 0, 'too early');
  assert.equal(receiptReminders(new Date('2027-03-14T07:00:00')).length, 0, 'not at night');
  const due = receiptReminders(new Date('2027-03-14T10:00:00'));
  assert.equal(due.length, 1);
  assert.match(due[0]!.text, /Telekom is due tomorrow/);
  assert.equal(receiptReminders(new Date('2027-03-14T11:00:00')).length, 0, 'once');

  const rec = fileChecked(tmp, { kind: 'receipt', sourcePath: src, vendor: 'Bosch', date: '2025-04-01', total: 200, currency: 'EUR', category: 'shopping', warrantyUntil: '2027-04-01' }, false);
  assert.ok(rec.ok);
  const w = receiptReminders(new Date('2027-03-10T10:00:00'));
  assert.equal(w.length, 1);
  assert.match(w[0]!.text, /warranty for Bosch .* ends on 2027-04-01/);
  assert.equal(receiptReminders(new Date('2027-03-11T10:00:00')).length, 0);
  assert.ok(!fileChecked(tmp, { kind: 'receipt', sourcePath: src, vendor: 'X', date: '2025-04-01', total: 1, currency: 'EUR', category: 'shopping', warrantyUntil: 'soon' }, false).ok);
});
