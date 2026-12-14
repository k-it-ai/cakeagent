// Self-update preview (what's new before the owner approves).
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('update preview: subjects from here to the target, cleaned and capped', async () => {
  const { whatsNew, whatsNewText } = await import('../src/update.js');
  const subjects = Array.from({ length: 15 }, (_, i) => `Change ${i}\u0007`).join('\n');
  const calls: string[][] = [];
  const run = async (_c: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'origin/main\n';
    if (args[0] === 'rev-parse') return 'abc123\n';
    if (args[0] === 'log') return subjects;
    return '';
  };
  const n = await whatsNew(run, { signersFile: '/nonexistent' });
  assert.equal(n.label, 'origin/main');
  assert.equal(n.total, 15);
  assert.equal(n.subjects.length, 12);
  assert.equal(n.subjects[0], 'Change 0');
  assert.ok(calls.some(a => a[0] === 'log' && a.includes('HEAD..abc123')));
  assert.ok(!calls.some(a => a[0] === 'merge' || a[0] === 'reset'), 'preview changes nothing');
  assert.match(whatsNewText(n), /15 changes[\s\S]*…and 3 more/);
  assert.equal(whatsNewText({ label: 'x', subjects: [], total: 0 }), 'Already up to date.');
});
