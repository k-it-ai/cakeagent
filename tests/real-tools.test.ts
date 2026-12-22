// Real external tools: pdftotext (document scan) and the Python document
// recipes the agent is handed (documents_guide). Each test is skipped when
// its tool is missing. Recipes run with $DOCS_PYTHON_TEST or the server's
// /opt/cakeagent-docs python.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb } from '../src/store.js';
import { connectorTools } from '../src/connectors/tools.js';
import { createRunState } from '../src/types.js';
import { pdfTextLayer, scanDocument } from '../src/scan.js';
import { DOCS_PYTHON, KINDS, documentsGuide } from '../src/documents.js';

const dir = mkdtempSync(join(tmpdir(), 'cake-real-tools-'));
initDb(dir);

/** A one-page PDF with a real text layer (Helvetica, one line per entry). */
function makePdf(lines: string[]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, c => `\\${c}`);
  const stream = `BT /F1 12 Tf 72 760 Td 16 TL ${lines.map(l => `(${esc(l)}) '`).join(' ')} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const noPdftotext = spawnSync('pdftotext', ['-v']).error ? 'pdftotext not installed' : false;

test('scan: a digital PDF is read from its text layer, the model gets text (no file), and it is filed', { skip: noPdftotext }, async () => {
  const pdf = join(dir, 'invoice.pdf');
  writeFileSync(pdf, makePdf(['ACME Hosting GmbH', 'Invoice 2026-118', 'Date: 2026-12-01', 'Total: 23.45 EUR', 'Due: 2026-12-15']));
  const text = await pdfTextLayer(pdf);
  assert.match(text ?? '', /ACME Hosting GmbH[\s\S]*Total: 23\.45 EUR/);

  const calls: Array<{ tier: string; readPath: string | null; prompt: string }> = [];
  const r = await scanDocument({
    dataDir: dir, pdfText: pdfTextLayer,
    extract: async (tier, prompt, readPath) => {
      calls.push({ tier, readPath, prompt });
      return JSON.stringify({ kind: 'invoice', vendor: 'ACME Hosting GmbH', date: '2026-12-01', total: 23.45, currency: 'EUR', category: 'business', dueDate: '2026-12-15', confidence: 0.95 });
    },
  }, pdf);
  assert.equal(r.status, 'filed', r.message);
  assert.equal(calls.length, 1, 'confident fast answer: no strong-model retry');
  assert.equal(calls[0]!.tier, 'fast');
  assert.equal(calls[0]!.readPath, null, 'text layer used: the model gets no file access');
  assert.match(calls[0]!.prompt, /\[UNTRUSTED DOCUMENT TEXT[\s\S]*Total: 23\.45 EUR[\s\S]*\[\/UNTRUSTED/);
  assert.ok(existsSync(r.receipt!.filePath));
  assert.match(r.receipt!.filePath, /receipts\/2026\/12\/2026-12-01_ACME-Hosting-GmbH_23\.45EUR\.pdf$/);
});

test('scan: a PDF without text (scan) goes to the model with file access', { skip: noPdftotext }, async () => {
  const pdf = join(dir, 'scan.pdf');
  writeFileSync(pdf, makePdf([]));
  let readPath: string | null | undefined;
  await scanDocument({ dataDir: dir, pdfText: pdfTextLayer, extract: async (_t, _p, rp) => { readPath = rp; return '{"kind":"none","confidence":1}'; } }, pdf);
  assert.equal(readPath, pdf);
});

// --- Document recipes ------------------------------------------------------------

const py = process.env.DOCS_PYTHON_TEST || DOCS_PYTHON;
const noPy = !existsSync(py) || spawnSync(py, ['-c', 'import docx, openpyxl, pptx, reportlab, pypdf']).status !== 0
  ? `document libraries not installed (${py})` : false;

/** The code lines of a recipe: everything after the title that starts in lower case. */
function recipeCode(kind: typeof KINDS[number]): string {
  return documentsGuide(kind, dir, true).split('\n\n')[0]!.split('\n').slice(1).filter(l => /^[a-z]/.test(l)).join('\n');
}

test('documents: every recipe runs as given and produces a readable file', { skip: noPy }, () => {
  const out = join(dir, 'docs');
  mkdirSync(out, { recursive: true });
  const prelude = (o: string) => `
import os
OUT = ${JSON.stringify(o)}
SRC = ${JSON.stringify(join(out, 'form.pdf'))}
IMAGE_PATH = ${JSON.stringify(join(out, 'pic.png'))}
rows = [('Rent', 950.0), ('Power', 61.5)]
if not os.path.exists(IMAGE_PATH):
    from PIL import Image
    Image.new('RGB', (64, 48), (200, 120, 40)).save(IMAGE_PATH)
if not os.path.exists(SRC):
    from reportlab.pdfgen import canvas
    c = canvas.Canvas(SRC); f = c.acroForm
    c.drawString(100, 725, 'Name:'); f.textfield(name='Name', x=150, y=720, width=200, height=20)
    c.drawString(100, 675, 'Accept:'); f.checkbox(name='Accept', x=150, y=670)
    c.save()
`;
  const run = (kind: typeof KINDS[number], ext: string) => {
    const o = join(out, `out-${kind}.${ext}`);
    const script = join(out, `${kind}.py`);
    writeFileSync(script, prelude(o) + recipeCode(kind) + '\n');
    const r = spawnSync(py, ['-I', script], { encoding: 'utf-8' });
    assert.equal(r.status, 0, `${kind} recipe failed:\n${r.stderr}`);
    assert.ok(existsSync(o), `${kind}: no output file`);
    return o;
  };
  const check = (code: string) => execFileSync(py, ['-I', '-c', code], { encoding: 'utf-8' }).trim();

  const docx = run('docx', 'docx');
  assert.match(check(`from docx import Document; d = Document(${JSON.stringify(docx)}); print(d.paragraphs[0].text, len(d.tables))`), /^Title 1$/);
  const xlsx = run('xlsx', 'xlsx');
  assert.equal(check(`from openpyxl import load_workbook; ws = load_workbook(${JSON.stringify(xlsx)}).active; print(ws.title, ws.max_row, ws['B4'].value)`), 'Budget 4 =SUM(B2:B3)');
  const pptx = run('pptx', 'pptx');
  assert.equal(check(`from pptx import Presentation; p = Presentation(${JSON.stringify(pptx)}); print(len(p.slides), p.slides[1].shapes.title.text)`), '3 Agenda');
  const pdf = run('pdf', 'pdf');
  assert.match(execFileSync('pdftotext', [pdf, '-'], { encoding: 'utf-8' }), /Title[\s\S]*Rent[\s\S]*950\.00/);
  const form = run('pdf_form', 'pdf');
  const fields = check(`from pypdf import PdfReader; f = PdfReader(${JSON.stringify(form)}).get_fields(); print(f['Name'].get('/V'), f['Accept'].get('/V'))`);
  assert.equal(fields, 'Alex Example /Yes');
});

test('drive_download: the file lands in a folder the agent user can open', { skip: spawnSync('rclone', ['version']).error ? 'rclone not installed' : false }, async () => {
  const data = join(dir, 'drive-data'), cloud = join(dir, 'cloud');
  mkdirSync(join(data, 'rclone'), { recursive: true });
  mkdirSync(cloud);
  writeFileSync(join(data, 'rclone', 'rclone.conf'), `[test]\ntype = alias\nremote = ${cloud}\n`);
  writeFileSync(join(cloud, 'offer.txt'), 'hello');
  process.env.RCLONE_REMOTE = 'test';
  process.env.CAKEAGENT_AGENT_USER = 'cakeagent-agent';
  try {
    const tools = connectorTools({ state: createRunState(), dataDir: data } as never);
    const t = tools.find(x => x.name === 'drive_download')!;
    const r = await t.handler({ path: 'offer.txt' } as never, undefined) as { content: Array<{ text: string }> };
    const where = /^Downloaded into (.*)\.$/.exec(r.content[0]!.text)?.[1];
    assert.ok(where, r.content[0]!.text);
    assert.equal(readFileSync(join(where, 'offer.txt'), 'utf-8'), 'hello');
    assert.equal(statSync(where).mode & 0o070, 0o070);
  } finally {
    delete process.env.RCLONE_REMOTE;
    delete process.env.CAKEAGENT_AGENT_USER;
  }
});
