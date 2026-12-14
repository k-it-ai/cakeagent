// Receipt and document scanner.
//
// The owner sends a photo or PDF (or a mail attachment is saved). The agent
// reads it — Claude reads images and PDFs directly — and calls file_receipt
// with the fields it extracted. Code then does the rest: validates, detects
// duplicates, files the original as data/receipts/YYYY/MM/<date>_<vendor>_<total>.<ext>,
// records it in SQLite, and (optionally) copies it to the cloud drive.
// list_receipts and export_receipts answer "what did I spend on X" and
// produce a CSV for taxes or an accountant.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { copyFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { writeNewFile } from './security.js';
import { extname, join } from 'node:path';
import { getDb, getKv, setKv, logAudit, loadSettings } from './store.js';
import type { RunState } from './types.js';
import { addTask } from './tasks.js';
import { driveWritable, driveUpload, safeRemotePath } from './connectors/drive.js';
import { log } from './logger.js';
import type { ScanOutcome } from './scan.js';

export const CATEGORIES = [
  'groceries', 'dining', 'transport', 'travel', 'housing', 'utilities', 'health', 'shopping',
  'electronics', 'entertainment', 'education', 'business', 'taxes', 'insurance', 'donations', 'other',
] as const;

export const DOC_KINDS = ['receipt', 'invoice', 'document'] as const;

export interface Receipt {
  id: number;
  kind: typeof DOC_KINDS[number];
  vendor: string;
  date: string; // YYYY-MM-DD
  total: number | null;
  currency: string | null;
  tax: number | null;
  category: string;
  paymentMethod: string | null;
  title: string | null;
  dueDate: string | null;
  notes: string | null;
  items: string | null;
  filePath: string;
  remotePath: string | null;
  createdAt: number;
  /** Remind the day before dueDate (owner tapped 📅). */
  remind: number;
  paidAt: number | null;
  warrantyUntil: string | null;
}

let ready = false;
function db() {
  const d = getDb();
  if (!ready) {
    d.exec(`CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, vendor TEXT NOT NULL, date TEXT NOT NULL,
      total REAL, currency TEXT, tax REAL, category TEXT NOT NULL,
      payment_method TEXT, title TEXT, due_date TEXT, notes TEXT, items TEXT,
      file_path TEXT NOT NULL, remote_path TEXT, created_at INTEGER NOT NULL)`);
    d.exec('CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts(date)');
    // Card buttons and reminders (added after the first version of the table).
    const cols = new Set((d.prepare('PRAGMA table_info(receipts)').all() as Array<{ name: string }>).map(c => c.name));
    for (const [c, def] of [['remind', 'INTEGER NOT NULL DEFAULT 0'], ['paid_at', 'INTEGER'], ['reminded_at', 'INTEGER'],
      ['warranty_until', 'TEXT'], ['warranty_noted', 'INTEGER']] as const) {
      if (!cols.has(c)) d.exec(`ALTER TABLE receipts ADD COLUMN ${c} ${def}`);
    }
    ready = true;
  }
  return d;
}

const ROW = `id, kind, vendor, date, total, currency, tax, category, payment_method AS paymentMethod, title,
  due_date AS dueDate, notes, items, file_path AS filePath, remote_path AS remotePath, created_at AS createdAt,
  remind, paid_at AS paidAt, warranty_until AS warrantyUntil`;

export function slug(s: string, max = 30): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, max) || 'unknown';
}

export function receiptFileName(r: { date: string; vendor: string; total: number | null; currency: string | null; title?: string | null }, ext: string): string {
  const amount = r.total !== null ? `_${r.total.toFixed(2)}${r.currency ?? ''}` : '';
  const what = r.title ? `${slug(r.vendor, 20)}_${slug(r.title, 30)}` : slug(r.vendor);
  return `${r.date}_${what}${amount}${ext}`;
}

export function findDuplicate(vendor: string, date: string, total: number | null): Receipt | null {
  if (total === null) return null;
  return (db().prepare(`SELECT ${ROW} FROM receipts WHERE lower(vendor) = lower(?) AND date = ? AND total = ? LIMIT 1`)
    .get(vendor, date, total) as Receipt | undefined) ?? null;
}

export interface FileReceiptInput {
  kind: typeof DOC_KINDS[number];
  sourcePath: string; // already validated by the caller
  vendor: string;
  date: string;
  total?: number;
  currency?: string;
  tax?: number;
  category: string;
  paymentMethod?: string;
  title?: string;
  dueDate?: string;
  notes?: string;
  items?: string[];
  warrantyUntil?: string;
}

export function fileReceipt(dataDir: string, raw: FileReceiptInput): Receipt {
  const input = { ...raw, currency: raw.currency?.toUpperCase() };
  const year = input.date.slice(0, 4), month = input.date.slice(5, 7);
  const dir = join(dataDir, 'receipts', year, month);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ext = (extname(input.sourcePath).toLowerCase().match(/^\.[a-z0-9]{1,5}$/)?.[0]) ?? '.bin';
  const base = receiptFileName({ date: input.date, vendor: input.vendor, total: input.total ?? null, currency: input.currency ?? null, title: input.title }, '');
  let target = join(dir, base + ext);
  for (let i = 2; existsSync(target); i++) target = join(dir, `${base}_${i}${ext}`);
  copyFileSync(input.sourcePath, target);
  const info = db().prepare(`INSERT INTO receipts
    (kind, vendor, date, total, currency, tax, category, payment_method, title, due_date, notes, items, file_path, created_at, warranty_until)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.kind, input.vendor.trim(), input.date, input.total ?? null, input.currency ?? null,
    input.tax ?? null, input.category, input.paymentMethod ?? null, input.title ?? null, input.dueDate ?? null,
    input.notes ?? null, input.items?.length ? JSON.stringify(input.items.slice(0, 100)) : null, target, Date.now(),
    input.warrantyUntil ?? null);
  return getReceipt(Number(info.lastInsertRowid))!;
}

export function getReceipt(id: number): Receipt | null {
  return (db().prepare(`SELECT ${ROW} FROM receipts WHERE id = ?`).get(id) as Receipt | undefined) ?? null;
}

export function listReceipts(f: { from?: string; to?: string; category?: string; vendor?: string; kind?: string; limit?: number }): Receipt[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.from) { where.push('date >= ?'); args.push(f.from); }
  if (f.to) { where.push('date <= ?'); args.push(f.to); }
  if (f.category) { where.push('category = ?'); args.push(f.category); }
  if (f.vendor) { where.push('lower(vendor) LIKE ?'); args.push(`%${f.vendor.toLowerCase()}%`); }
  if (f.kind) { where.push('kind = ?'); args.push(f.kind); }
  return db().prepare(`SELECT ${ROW} FROM receipts ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY date DESC, id DESC LIMIT ?`).all(...args, f.limit ?? 500) as Receipt[];
}

export function totals(rows: Receipt[]): string {
  const byCur = new Map<string, number>();
  const byCat = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.total === null || !r.currency) continue;
    byCur.set(r.currency, (byCur.get(r.currency) ?? 0) + r.total);
    const m = byCat.get(r.category) ?? new Map<string, number>();
    m.set(r.currency, (m.get(r.currency) ?? 0) + r.total);
    byCat.set(r.category, m);
  }
  const fmt = (m: Map<string, number>) => [...m].map(([c, v]) => `${v.toFixed(2)} ${c}`).join(' + ');
  const lines = [`Total: ${fmt(byCur) || '—'}`];
  for (const [cat, m] of [...byCat].sort((a, b) => [...b[1].values()][0]! - [...a[1].values()][0]!)) lines.push(`  ${cat}: ${fmt(m)}`);
  return lines.join('\n');
}

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  // Spreadsheet formula injection: a vendor name like "=HYPERLINK(...)".
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Receipt[]): string {
  const head = ['id', 'kind', 'date', 'vendor', 'title', 'category', 'total', 'currency', 'tax', 'payment_method', 'due_date', 'notes', 'file'];
  const lines = [head.join(',')];
  for (const r of [...rows].reverse()) {
    lines.push([r.id, r.kind, r.date, r.vendor, r.title, r.category, r.total, r.currency, r.tax, r.paymentMethod, r.dueDate, r.notes,
      r.remotePath ?? r.filePath.split('/').slice(-3).join('/')].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

export function deleteReceipt(id: number): Receipt | null {
  const r = getReceipt(id);
  if (!r) return null;
  db().prepare('DELETE FROM receipts WHERE id = ?').run(id);
  try { unlinkSync(r.filePath); } catch { /* already gone */ }
  return r;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(d: string): boolean {
  if (!ISO_DATE.test(d)) return false;
  const t = new Date(`${d}T12:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

/** One line for the owner: "🧾 REWE · 23.45 EUR · groceries · 12 Dec 2026". */
export function confirmationLine(r: Receipt): string {
  const d = new Date(`${r.date}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const amount = r.total !== null ? ` · ${r.total.toFixed(2)} ${r.currency ?? ''}` : '';
  const what = r.title ? ` — ${r.title}` : '';
  const due = r.dueDate ? ` · due ${r.dueDate}` : '';
  return `🧾 ${r.vendor}${what}${amount} · ${r.category} · ${d}${due}`;
}

// --- Card with buttons, reminders -------------------------------------------------
// After filing, the owner gets one line with buttons: 📅 remind me the day
// before the due date · 💶 paid · 🛡 2-year warranty · ↩️ undo. Reminders and
// warranty notes come from the heartbeat (receiptReminders).

type CardSender = (text: string, buttons: Array<Array<{ text: string; data: string }>>) => Promise<unknown>;
let cardSender: CardSender | null = null;
export function initReceiptCards(send: CardSender | null): void { cardSender = send; }

/** EU legal guarantee is two years; other periods can be set by the agent. */
export const WARRANTY_MONTHS = 24;

export function addMonths(date: string, months: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

export function cardButtons(r: Receipt): Array<Array<{ text: string; data: string }>> {
  const row: Array<{ text: string; data: string }> = [];
  if (r.dueDate && !r.paidAt) row.push({ text: r.remind ? '📅 Reminder on' : '📅 Remind me', data: `rc:${r.id}:r` });
  if (r.kind === 'invoice' && !r.paidAt) row.push({ text: '💶 Paid', data: `rc:${r.id}:p` });
  if (r.kind === 'invoice' && !r.paidAt) row.push({ text: '✅ Task', data: `rc:${r.id}:t` });
  if (r.kind === 'receipt' && !r.warrantyUntil) row.push({ text: '🛡 Warranty', data: `rc:${r.id}:w` });
  const undo = { text: '↩️ Undo', data: `rc:${r.id}:u` };
  // Four buttons squeeze their labels on a phone: Undo gets its own row then.
  return row.length >= 3 ? [row, [undo]] : [[...row, undo]];
}

export function cardText(r: Receipt): string {
  const extra = [
    r.paidAt ? '✅ paid' : '',
    r.remind && !r.paidAt && r.dueDate ? `📅 reminder the day before ${r.dueDate}` : '',
    r.warrantyUntil ? `🛡 warranty until ${r.warrantyUntil}` : '',
  ].filter(Boolean).join(' · ');
  return confirmationLine(r) + (extra ? `\n${extra}` : '');
}

/** Send the card; false when no chat is wired up (tests, CLI). */
export function sendCard(r: Receipt, note = ''): boolean {
  if (!cardSender) return false;
  cardSender(cardText(r) + (note ? `\n${note}` : ''), cardButtons(r))
    .catch(err => log.warn({ context: 'receipts', err: (err as Error).message }, 'Receipt card failed'));
  return true;
}

/** A card button. Returns the new card (text + buttons) or a short answer. */
export function handleReceiptButton(data: string): { text: string; buttons?: Array<Array<{ text: string; data: string }>> } {
  const m = /^rc:(\d{1,9}):([rpwut])$/.exec(data);
  const r = m ? getReceipt(Number(m[1])) : null;
  if (!m || !r) return { text: 'This receipt is no longer in the archive.' };
  const d = db();
  switch (m[2]) {
    case 'r': d.prepare('UPDATE receipts SET remind = 1 - remind, reminded_at = NULL WHERE id = ?').run(r.id); break;
    case 'p': d.prepare('UPDATE receipts SET paid_at = ? WHERE id = ?').run(Date.now(), r.id); break;
    case 'w': d.prepare('UPDATE receipts SET warranty_until = ? WHERE id = ?').run(addMonths(r.date, WARRANTY_MONTHS), r.id); break;
    case 't': {
      const t = addTask({ kind: 'todo', title: `Pay ${r.vendor}${r.total !== null ? ` (${r.total.toFixed(2)}${r.currency ? ` ${r.currency}` : ''})` : ''}`, due: r.dueDate ?? undefined, source: `receipt #${r.id}` });
      return { text: `${cardText(r)}\n${typeof t === 'string' ? t : `✅ On your list as #${t.id} — /tasks`}`, buttons: cardButtons(r) };
    }
    case 'u': {
      deleteReceipt(r.id);
      logAudit('receipt_undone', `#${r.id}`);
      return { text: `↩️ Removed #${r.id} (${r.vendor}) from the archive.` };
    }
  }
  logAudit('receipt_button', `#${r.id} ${m[2]}`);
  const now = getReceipt(r.id)!;
  return { text: cardText(now), buttons: cardButtons(now) };
}

/**
 * Due reminders (the day before, from 9:00) and warranty notes (30 days
 * before the end). Each fires once. Returns cards to send.
 */
export function receiptReminders(now = new Date()): Array<{ text: string; buttons: Array<Array<{ text: string; data: string }>> }> {
  if (now.getHours() < 9 || now.getHours() >= 21) return [];
  const iso = (t: Date) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  const today = iso(now);
  const tomorrow = iso(new Date(now.getTime() + 86400_000));
  const in30 = iso(new Date(now.getTime() + 30 * 86400_000));
  const d = db();
  const out: Array<{ text: string; buttons: Array<Array<{ text: string; data: string }>> }> = [];
  const due = d.prepare(`SELECT ${ROW} FROM receipts WHERE remind = 1 AND paid_at IS NULL AND reminded_at IS NULL
    AND due_date IS NOT NULL AND due_date <= ? LIMIT 10`).all(tomorrow) as Receipt[];
  for (const r of due) {
    d.prepare('UPDATE receipts SET reminded_at = ? WHERE id = ?').run(now.getTime(), r.id);
    const when = r.dueDate! < today ? `was due ${r.dueDate}` : r.dueDate === today ? 'is due today' : 'is due tomorrow';
    out.push({ text: `⏰ ${r.vendor}${r.title ? ` — ${r.title}` : ''} ${when}${r.total !== null ? ` (${r.total.toFixed(2)} ${r.currency ?? ''})` : ''}.`,
      buttons: r.kind === 'invoice' ? [[{ text: '💶 Paid', data: `rc:${r.id}:p` }]] : [] });
  }
  const ending = d.prepare(`SELECT ${ROW} FROM receipts WHERE warranty_until IS NOT NULL AND warranty_noted IS NULL
    AND warranty_until <= ? AND warranty_until >= ? LIMIT 10`).all(in30, today) as Receipt[];
  for (const r of ending) {
    d.prepare('UPDATE receipts SET warranty_noted = ? WHERE id = ?').run(now.getTime(), r.id);
    out.push({ text: `🛡 The warranty for ${r.vendor}${r.title ? ` — ${r.title}` : ''} (bought ${r.date}) ends on ${r.warrantyUntil}. Anything broken or worth claiming? Ask me and I'll find the receipt.`, buttons: [] });
  }
  return out;
}

export type FileResult = { ok: true; receipt: Receipt; message: string; carded: boolean } | { ok: false; duplicate?: boolean; message: string };

/** Validate, check for duplicates, archive, and copy to the cloud folder. */
export function fileChecked(dataDir: string, a: FileReceiptInput, allowDuplicate: boolean): FileResult {
  if (!validDate(a.date)) return { ok: false, message: 'date must be a real date as YYYY-MM-DD. If it is unreadable, ask the owner.' };
  if (a.dueDate && !validDate(a.dueDate)) return { ok: false, message: 'dueDate must be YYYY-MM-DD.' };
  if (a.warrantyUntil && !validDate(a.warrantyUntil)) return { ok: false, message: 'warrantyUntil must be YYYY-MM-DD.' };
  if (a.kind !== 'document' && (a.total === undefined || !a.currency)) {
    return { ok: false, message: 'Receipts and invoices need total and currency. If they are unreadable, ask the owner.' };
  }
  if (a.kind === 'document' && !a.title) return { ok: false, message: 'Documents need a short title.' };
  if (!(CATEGORIES as readonly string[]).includes(a.category)) a = { ...a, category: 'other' };
  if (!allowDuplicate) {
    const dup = findDuplicate(a.vendor, a.date, a.total ?? null);
    if (dup) return { ok: false, duplicate: true, message: `Looks like a duplicate of #${dup.id} (${dup.vendor}, ${dup.date}, ${dup.total} ${dup.currency}). Ask the owner; if it is a separate purchase, file again with allowDuplicate: true.` };
  }
  let r: Receipt;
  try {
    r = fileReceipt(dataDir, a);
  } catch (err) {
    return { ok: false, message: `Filing failed: ${(err as Error).message.slice(0, 200)}` };
  }
  logAudit('receipt_filed', `#${r.id} ${r.kind} ${r.vendor} ${r.total ?? ''} ${r.currency ?? ''}`);

  // Copy to the cloud drive in the background; a slow upload must not
  // hold up the reply.
  const folder = loadSettings().receiptsDriveFolder;
  if (folder && driveWritable()) {
    const remoteDir = safeRemotePath(`${folder}/${r.date.slice(0, 4)}/${r.date.slice(5, 7)}`);
    if (remoteDir) {
      driveUpload(dataDir, r.filePath, remoteDir).then(() => {
        const remotePath = `${remoteDir}/${r.filePath.split('/').pop()}`;
        getDb().prepare('UPDATE receipts SET remote_path = ? WHERE id = ?').run(remotePath, r.id);
      }).catch(err => log.warn({ context: 'receipts', err: (err as Error).message }, 'Drive upload failed'));
    }
  }
  const carded = sendCard(r);
  const due = r.dueDate && !carded ? ` Due ${r.dueDate} — offer a reminder.` : '';
  const note = carded ? ' The owner already got a card with buttons (reminder, paid, warranty, undo): do not repeat the details, add only what else matters.' : '';
  return { ok: true, receipt: r, carded, message: `Filed #${r.id}: ${r.filePath.split('/').pop()}.${due}${note}` };
}

export function receiptTools(ctx: {
  state: RunState;
  dataDir: string;
  isAllowedOutboundFile: (p: string) => { ok: true; path: string } | { ok: false; reason: string };
  scan?: (path: string, opts: { allowDuplicate?: boolean }) => Promise<ScanOutcome>;
}): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const { state, dataDir } = ctx;
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  const mainOnly = () => state.currentGroupFolder === 'main' ? null : text('Receipts are only available in the main chat.');

  return [
    tool(
      'file_receipt',
      'File a receipt, invoice or important document the owner sent (photo/PDF in data/downloads). Read the file first and extract the fields yourself. ' +
      'Receipts/invoices need vendor, date, total and currency. Documents (letters, contracts, notices) need a title; set dueDate if there is a deadline. ' +
      'The original is renamed and archived; returns the id. Confirm to the owner in one short line.',
      {
        kind: z.enum(DOC_KINDS),
        sourcePath: z.string().min(1).max(500).describe('Path of the photo/PDF as given in the message'),
        vendor: z.string().min(1).max(120).describe('Shop, company or sender'),
        date: z.string().describe('Date on the document, YYYY-MM-DD'),
        total: z.number().min(-1_000_000).max(10_000_000).optional().describe('Amount paid / due, as printed'),
        currency: z.string().regex(/^[A-Za-z]{3}$/).optional().describe('ISO code: EUR, USD, …'),
        tax: z.number().min(0).max(10_000_000).optional().describe('VAT / sales tax amount if printed'),
        category: z.enum(CATEGORIES),
        paymentMethod: z.string().max(40).optional().describe('card, cash, PayPal, invoice, …'),
        title: z.string().max(120).optional().describe('For documents: what it is ("Tax assessment 2025")'),
        dueDate: z.string().optional().describe('Payment or reply deadline, YYYY-MM-DD'),
        notes: z.string().max(500).optional(),
        items: z.array(z.string().max(120)).max(100).optional().describe('Line items, if useful'),
        warrantyUntil: z.string().optional().describe('YYYY-MM-DD, only if the owner or the receipt states a warranty period'),
        allowDuplicate: z.boolean().optional().describe('Set true only after the owner confirmed a suspected duplicate'),
      },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        const checked = ctx.isAllowedOutboundFile(a.sourcePath);
        if (!checked.ok) return text(`Cannot file: ${checked.reason}`);
        const { allowDuplicate, ...input } = a;
        return text(fileChecked(dataDir, { ...input, sourcePath: checked.path }, allowDuplicate ?? false).message);
      },
    ),
    ...(ctx.scan ? [tool(
      'scan_document',
      'First step for any photo or PDF that may be a receipt, invoice or official document: reads it on a cheap model (the strong one only if needed), checks the fields and files it. ' +
      'Do not Read the image yourself first. Relay the result line to the owner. If it says "not a document", handle the file normally; if fields are missing, ask the owner for just those and use file_receipt.',
      {
        path: z.string().min(1).max(500).describe('Path of the photo/PDF as given in the message'),
        sentAsPhoto: z.boolean().optional().describe('true if the owner sent it as a Telegram photo (compressed), not as a file'),
        allowDuplicate: z.boolean().optional().describe('Set true only after the owner confirmed a suspected duplicate'),
      },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        const checked = ctx.isAllowedOutboundFile(a.path);
        if (!checked.ok) return text(`Cannot read: ${checked.reason}`);
        const r = await ctx.scan!(checked.path, { allowDuplicate: a.allowDuplicate });
        let tip = '';
        if (a.sentAsPhoto && (r.status === 'incomplete' || r.status === 'error') && !getKv('receipts:photo_tip')) {
          setKv('receipts:photo_tip', '1');
          tip = '\nTell the owner once: Telegram shrinks photos; sending the receipt "as a file" (📎 → File) keeps small print readable.';
        }
        switch (r.status) {
          case 'filed': return text(r.carded ? `${r.message}${tip}` : `${confirmationLine(r.receipt!)}\n${r.message}${tip}`);
          case 'duplicate': return text(r.message);
          case 'not_document': return text('Not a receipt or document — handle the file normally (you may Read it).');
          case 'incomplete': return text(`${r.message} Found so far: ${JSON.stringify(r.extraction)}. Ask the owner for the missing fields, then file_receipt.${tip}`);
          default: return text(`${r.message}${tip}`);
        }
      },
    )] : []),
    tool(
      'list_receipts',
      'List filed receipts/invoices/documents with totals per currency and category. Use for "what did I spend on X", "show my invoices from March", tax prep.',
      {
        from: z.string().optional().describe('YYYY-MM-DD'),
        to: z.string().optional().describe('YYYY-MM-DD'),
        category: z.enum(CATEGORIES).optional(),
        vendor: z.string().max(120).optional(),
        kind: z.enum(DOC_KINDS).optional(),
      },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        if ((a.from && !validDate(a.from)) || (a.to && !validDate(a.to))) return text('Dates must be YYYY-MM-DD.');
        const rows = listReceipts(a);
        if (!rows.length) return text('Nothing filed for that filter.');
        const list = rows.slice(0, 60).map(r =>
          `#${r.id} ${r.date} ${r.vendor}${r.title ? ` — ${r.title}` : ''} · ${r.total ?? ''} ${r.currency ?? ''} · ${r.category}${r.dueDate ? ` · due ${r.dueDate}` : ''}`).join('\n');
        return text(`${list}${rows.length > 60 ? `\n…and ${rows.length - 60} more` : ''}\n\n${totals(rows)}`);
      },
    ),
    tool(
      'export_receipts',
      'Export filed receipts as a CSV file (for taxes or an accountant). Send it with send_file afterwards.',
      { from: z.string(), to: z.string(), category: z.enum(CATEGORIES).optional() },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        if (!validDate(a.from) || !validDate(a.to)) return text('Dates must be YYYY-MM-DD.');
        const rows = listReceipts({ ...a, limit: 100_000 });
        const dir = join(dataDir, 'tmp');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, `receipts_${a.from}_${a.to}${a.category ? `_${a.category}` : ''}.csv`);
        writeNewFile(path, toCsv(rows));
        return text(`Wrote ${rows.length} rows to ${path}.\n${totals(rows)}`);
      },
    ),
    tool(
      'delete_receipt',
      'Remove a filed receipt (when the owner says it was wrong or a duplicate). Deletes the local copy, not the drive copy.',
      { id: z.number().int().positive() },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        const r = deleteReceipt(a.id);
        if (r) logAudit('receipt_deleted', `#${a.id}`);
        return text(r ? `Removed #${a.id}.` : `No receipt #${a.id}.`);
      },
    ),
  ];
}
