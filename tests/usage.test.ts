import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/store.js';
import { recordRun } from '../src/usage.js';

let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'cakeagent-usage-')); initDb(tmp); });
after(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

test('usage: each run costs its difference to the session total; a failed run keeps the baseline', () => {
  const run = (cost: number, input = 10, output = 5) =>
    recordRun({ sessionId: 's1', lane: 'chat', totalCostUsd: cost, inputTokens: input, outputTokens: output });
  assert.equal(run(0.5), 0.5);
  assert.equal(run(0.8, 20, 10), 0.8 - 0.5);
  assert.equal(run(0, 0, 0), 0, 'a run that failed before the model answered');
  assert.ok(Math.abs(run(1.0, 30, 15) - 0.2) < 1e-9, 'not the whole session again');
});
