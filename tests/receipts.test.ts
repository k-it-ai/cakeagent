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
});

test('receipts: delete removes the row and the local file', () => {
  const r = listReceipts({ vendor: 'bahn' })[0]!;
  assert.ok(deleteReceipt(r.id));
  assert.ok(!existsSync(r.filePath));
  assert.equal(deleteReceipt(r.id), null);
});
