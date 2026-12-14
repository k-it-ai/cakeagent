import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb, logAudit, addSchedule } from '../src/store.js';
import { remember, readTopic } from '../src/memory.js';
import { memoryView, handleMemoryButton, activityText } from '../src/activity.js';

let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'cakeagent-activity-')); initDb(tmp); });
after(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

test('/memory: empty, list, read, two-step forget', () => {
  assert.equal(memoryView(tmp).buttons.length, 0);
  remember(tmp, 'travel', 'Prefers aisle seats', 'Travel preferences');
  remember(tmp, 'profile', 'Name: Alex', 'Who the owner is');
  const v = memoryView(tmp);
  assert.match(v.text, /\*travel\* — Travel preferences · 1 fact/);
  assert.deepEqual(v.buttons.find(r => r[0]!.data === 'mm:v:travel')!.map(b => b.data), ['mm:v:travel', 'mm:d:travel']);
  assert.match(handleMemoryButton(tmp, 'mm:v:travel').text, /aisle seats/);
  const ask = handleMemoryButton(tmp, 'mm:d:travel');
  assert.match(ask.text, /cannot be undone/);
  assert.ok(readTopic(tmp, 'travel'), 'asking does not delete');
  const done = handleMemoryButton(tmp, 'mm:y:travel');
  assert.match(done.text, /Forgot "travel"/);
  assert.equal(readTopic(tmp, 'travel'), null);
  assert.match(handleMemoryButton(tmp, 'mm:y:travel').text, /already gone/);
  assert.equal(handleMemoryButton(tmp, 'mm:y:../etc').text, 'Unknown action.');
  assert.equal(handleMemoryButton(tmp, 'mm:x:profile').text, 'Unknown action.');
});

test('/activity: plain-word counts, blocked steps, upcoming schedules', () => {
  logAudit('mail_sent', 'a'); logAudit('mail_sent', 'b'); logAudit('receipt_filed', 'x');
  logAudit('bash_denied', 'rm'); logAudit('injection_detected', 'y');
  logAudit('agent_run_error', 'z'); logAudit('vault_read', 'internal');
  addSchedule({ groupFolder: 'main', chatId: '1', task: '[PRICE WATCH] #3\nsecret stuff', scheduleType: 'cron', scheduleValue: '5 10 * * *',
    contextMode: 'isolated', nextRun: new Date(Date.now() + 3600_000).toISOString(), status: 'active', recurring: true, system: false, systemKey: null });
  const t = activityText();
  assert.match(t, /• 2 mails sent/);
  assert.match(t, /• 1 receipt filed/);
  assert.match(t, /🛡 2 risky steps blocked/);
  assert.match(t, /⚠️ 1 thing went wrong/);
  assert.ok(!t.includes('vault'), 'internal events stay out');
  assert.match(t, /\*Coming up\*\n• .+ — #3 \(/);
});

test('/activity counts every event of the day, not just the newest 500', () => {
  for (let i = 0; i < 700; i++) logAudit('web_fetch', `https://example.com/${i}`);
  assert.match(activityText(), /• 70\d web pages read/);
});
