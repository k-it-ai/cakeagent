import { test } from 'node:test';
import assert from 'node:assert/strict';
import { documentsGuide, documentTools, KINDS, DOCS_PYTHON } from '../src/documents.js';
import type { RunState } from '../src/types.js';

test('documents: every kind has a recipe that names the interpreter and the output folders', () => {
  for (const k of KINDS) {
    const g = documentsGuide(k, '/opt/cakeagent/data', true);
    assert.ok(g.includes(DOCS_PYTHON), k);
    assert.ok(g.includes('/opt/cakeagent/data/downloads/main'), k);
    assert.match(g, /data, never|is data/, `${k}: outside text is data`);
  }
  assert.match(documentsGuide('pdf_form', '/d', true), /Never sign/);
  assert.match(documentsGuide('docx', '/d', false), /not installed/);
});

test('documents: guide is main chat only', async () => {
  const g = documentTools({ currentGroupFolder: 'family' } as RunState, '/d')[0]!;
  assert.match((await g.handler({ kind: 'docx' }, {})).content[0].text, /only be made in the main chat/);
});
