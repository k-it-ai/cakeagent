import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/store.js';
import { trackParcel, addTask, listTasks, completeTask, updateTask, snoozeTask, tasksView, handleTaskButton, taskLine, realDate, taskTools } from '../src/tasks.js';
import type { ToolText } from '../src/types.js';
import { fileReceipt, handleReceiptButton, cardButtons } from '../src/receipts.js';

let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'cakeagent-tasks-')); initDb(tmp); });
after(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

const day = (d: Date) => d.toISOString().slice(0, 10);

test('tasks: add validates, cleans and de-duplicates', () => {
  assert.equal(addTask({ kind: 'todo', title: '   ' }), 'A task needs a title.');
  assert.equal(addTask({ kind: 'todo', title: 'x', due: '2026-02-30' }), 'due must be YYYY-MM-DD.');
  assert.ok(realDate('2028-02-29') && !realDate('2027-02-29') && !realDate('29.02.2028'));
  const t = addTask({ kind: 'todo', title: 'Call\nthe landlord\u0007', due: '2026-12-18' });
  assert.ok(typeof t !== 'string');
  assert.equal(t.title, 'Call the landlord');
  const again = addTask({ kind: 'todo', title: 'call the LANDLORD' });
  assert.ok(typeof again !== 'string' && again.id === t.id, 'same open task is one task');
  const w = addTask({ kind: 'waiting', title: 'Offer for the kitchen', who: 'Bob' });
  assert.ok(typeof w !== 'string' && w.id !== t.id);
});

test('tasks: list order, done, update, snooze', () => {
  const open = listTasks();
  assert.equal(open[0].title, 'Call the landlord', 'dated tasks first');
  const id = open[0].id;
  assert.equal(updateTask(id, { due: '13.12.' }), 'due must be YYYY-MM-DD.');
  const u = updateTask(id, { title: 'Call the landlord about the heating', due: null });
  assert.ok(typeof u !== 'string' && u.due === null && u.title.endsWith('heating'));
  const s = snoozeTask(id, 3, new Date('2026-12-14T10:00:00'));
  assert.equal(s?.due, '2026-12-17');
  assert.ok(completeTask(id));
  assert.equal(completeTask(id), null, 'closing twice is a no-op');
  assert.equal(listTasks('done')[0].id, id);
  assert.equal(updateTask(id, { title: 'nope' }), 'No open task with that id.');
});

test('tasks: task_list lines flag overdue tasks and quiet waiting loops (what the brief nudges about)', () => {
  const now = new Date();
  const overdue = addTask({ kind: 'promised', title: 'Send Anna the contract', who: 'Anna', due: day(new Date(now.getTime() - 2 * 86400_000)) });
  const later = addTask({ kind: 'todo', title: 'Renew passport', due: day(new Date(now.getTime() + 20 * 86400_000)) });
  const quiet = addTask({ kind: 'waiting', title: 'Refund from the airline', who: 'Airline' }, now.getTime() - 5 * 86400_000);
  assert.ok(typeof overdue !== 'string' && typeof later !== 'string' && typeof quiet !== 'string');
  assert.doesNotMatch(taskLine(later, now), /overdue|quiet|today/);
  assert.match(taskLine(overdue, now), /🤝 #\d+ Send Anna the contract \(to Anna\) · ⚠️ overdue/);
  assert.match(taskLine(quiet, now), /quiet for 5 days/);
});

test('tasks: /tasks view and buttons', () => {
  const v = tasksView();
  assert.match(v.text, /\*To do\*/);
  assert.match(v.text, /\*Waiting on others\*/);
  const first = v.buttons[0];
  assert.match(first[0].data, /^tk:\d+:d$/);
  assert.match(first[1].data, /^tk:\d+:s$/);
  const id = Number(first[0].data.split(':')[1]);
  assert.match(handleTaskButton(`tk:${id}:s`), /moved to \d{4}-\d{2}-\d{2}/);
  assert.equal(handleTaskButton(`tk:${id}:d`), `Done: #${id}.`);
  assert.equal(handleTaskButton(`tk:${id}:d`), 'Already closed.');
  assert.equal(handleTaskButton('tk:1:x'), 'Unknown action.');
  assert.equal(handleTaskButton('tk:abc:d'), 'Unknown action.');
});

test('tasks: task_add tracks a task', async () => {
  const main = taskTools().find(t => t.name === 'task_add')!;
  const ok = await main.handler({ kind: 'todo', title: 'Buy milk' }, {});
  assert.match((ok as ToolText).content[0]!.text, /^Tracked: ✅ #\d+ Buy milk/);
});

test('tasks: invoice card has a ✅ Task button', () => {
  const src = join(tmp, 'inv.pdf');
  writeFileSync(src, 'pdf');
  const r = fileReceipt(tmp, { kind: 'invoice', sourcePath: src, vendor: 'Stadtwerke', date: '2026-12-10', total: 120, currency: 'EUR', category: 'utilities', dueDate: '2026-12-28' });
  const btn = cardButtons(r)[0].find(b => b.text === '✅ Task');
  assert.equal(btn?.data, `rc:${r.id}:t`);
  const res = handleReceiptButton(btn!.data);
  assert.match(res.text, /On your list as #\d+/);
  const t = listTasks().find(x => x.source === `receipt #${r.id}`);
  assert.equal(t?.title, 'Pay Stadtwerke (120.00 EUR)');
  assert.equal(t?.due, '2026-12-28');
});

test('ideas: card with ➕ buttons; a tap adds the task once', async () => {
  const { initIdeas, offerIdeas, handleIdeaButton } = await import('../src/tasks.js');
  const shown: Array<{ text: string; data: string[] }> = [];
  initIdeas(async (text, buttons) => { shown.push({ text, data: buttons.flat().map(b => b.data) }); });
  assert.equal(await offerIdeas([{ title: '  ' }]), 'No usable ideas.');
  assert.equal(await offerIdeas([{ title: 'Book the dentist', why: 'last check a year ago' }, { title: 'Market in the old town', due: '2026-12-19' }]), 'Shown with ➕ buttons.');
  assert.match(shown[0]!.text, /1\. Book the dentist — last check a year ago\n2\. Market in the old town/);
  assert.equal(shown[0]!.data.length, 2);
  const r = handleIdeaButton(shown[0]!.data[1]!);
  assert.match(r, /On your list as #\d+/);
  const t = listTasks().find(x => x.title === 'Market in the old town');
  assert.equal(t?.due, '2026-12-19');
  assert.match(handleIdeaButton(shown[0]!.data[1]!), /On your list as #\d+/, 'same task again, not a duplicate');
  assert.equal(listTasks().filter(x => x.title === 'Market in the old town').length, 1);
  assert.equal(handleIdeaButton('id:deadbeef:0'), 'This idea has expired.');
  await offerIdeas([{ title: 'b' + 'x' }]); await offerIdeas([{ title: 'ccc' }]);
  assert.match(await offerIdeas([{ title: 'ddd' }]), /Enough ideas/);
  initIdeas(null);
});

test('parcels: the shop\'s and the carrier\'s mails keep one entry up to date', () => {
  const now = new Date('2026-12-14T12:00:00');
  const parcels = () => listTasks().filter(t => t.source?.startsWith('parcel:')).map(t => [t.title, t.due]);
  trackParcel({ shop: 'Zalando', status: 'shipped' }, now);
  trackParcel({ shop: 'zalando', status: 'shipped', tracking: 'JJD0001234', eta: '2026-12-16' }, now);
  assert.deepEqual(parcels(), [['Parcel from Zalando (…1234)', '2026-12-16']]);
  trackParcel({ shop: 'DHL', status: 'today', tracking: 'JJD0001234' }, now);
  assert.deepEqual(parcels(), [['Parcel from Zalando (…1234), arrives today', '2026-12-14']]);
  trackParcel({ shop: 'Zalando', status: 'shipped', tracking: 'JJD0009999' }, now);
  assert.equal(parcels().length, 2, 'a second parcel of the same shop');
  trackParcel({ shop: 'DHL', status: 'pickup', tracking: 'JJD0001234' }, now);
  assert.deepEqual(parcels().find(p => p[0]!.includes('1234')), ['Parcel from Zalando (…1234), ready for pickup', null]);
  trackParcel({ shop: 'DHL', status: 'delivered', tracking: 'JJD0001234' }, now);
  assert.deepEqual(parcels(), [['Parcel from Zalando (…9999)', null]]);
  assert.equal(trackParcel({ shop: 'Unknown', status: 'delivered' }, now), null, 'delivered, never seen before');
  trackParcel({ shop: 'Other', status: 'delivered' }, new Date('2027-01-20T12:00:00'));
  assert.equal(parcels().length, 0, 'a parcel nobody reports on leaves the list after a month');
});

test('parcels: news about one that was already taken off the list is not lost', () => {
  const sent = new Date('2026-10-01T10:00:00Z');
  trackParcel({ shop: 'Slowboat', status: 'shipped', tracking: 'SLOW12345678' }, sent);
  const late = trackParcel({ shop: 'Slowboat', status: 'pickup', tracking: 'SLOW12345678' }, new Date(sent.getTime() + 35 * 86_400_000));
  assert.equal(late?.title, 'Parcel from Slowboat (…5678), ready for pickup');
  assert.equal(late?.status, 'open');
  assert.equal(listTasks('open').filter(t => t.title.includes('Slowboat')).length, 1);
});
