// Owner approval rules: allow / ask / block per tool, never-list, buttons.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as store from '../src/store.js';
import { loadRules, neverAllow, removeRule, ruleFor, ruleProblem, setRule, MAX_RULES } from '../src/rules.js';
import { initApprovals, requestApproval, resolveApproval } from '../src/approvals.js';
import type { Button } from '../src/types.js';

before(() => { store.initDb(mkdtempSync(join(tmpdir(), 'rules-'))); });

test('never-list: paying, deleting, sending, sharing and permissions', () => {
  for (const t of ['send_message', 'sendMessage', 'delete_page', 'create_payment', 'transfer_funds', 'share_file',
    'post_comment', 'invite_user', 'update_permissions', 'trash_thread', 'forward', 'reply_to_email', 'set_password', 'place_order']) {
    assert.equal(neverAllow(t), true, t);
  }
  for (const t of ['create_page', 'update_page', 'add_label', 'create_draft', 'list_projects', 'move_card', 'postgres_query', 'reorder_list']) {
    assert.equal(neverAllow(t), false, t);
  }
});

test('rules: what may be saved', () => {
  assert.match(ruleProblem('notion:delete_page', 'allow')!, /always asks/);
  assert.match(ruleProblem('notion', 'allow')!, /one tool at a time/);
  assert.match(ruleProblem('cakeagent:send_mail', 'allow')!, /only be blocked/);
  assert.match(ruleProblem('cakeagent', 'block')!, /Name the built-in tool/);
  assert.match(ruleProblem('bad target!', 'block')!, /Target/);
  assert.equal(ruleProblem('notion:create_page', 'allow'), null);
  assert.equal(ruleProblem('notion', 'block'), null);
  assert.equal(ruleProblem('cakeagent:place_call', 'block'), null);
});

test('rules: tool rule beats server rule; stricter wins on a tie; allow on never-list ignored', () => {
  assert.equal(setRule('notion', 'ask'), null);
  assert.equal(setRule('notion:create_page', 'allow'), null);
  assert.equal(ruleFor('notion', 'create_page'), 'allow');
  assert.equal(ruleFor('notion', 'search'), 'ask');
  assert.equal(ruleFor('github', 'list_repos'), null);
  // A stored allow for a never-list tool (e.g. edited by hand) does nothing.
  assert.equal(ruleFor('slack', 'send_message', [{ target: 'slack:send_message', action: 'allow' }]), null);
  assert.equal(ruleFor('x', 'y', [{ target: 'x:y', action: 'allow' }, { target: 'x:y', action: 'block' }]), 'block');
  assert.equal(setRule('notion:create_page', 'block'), null);
  assert.equal(loadRules().filter(r => r.target === 'notion:create_page').length, 1, 'replaced, not added');
  assert.equal(ruleFor('notion', 'create_page'), 'block');
  assert.equal(removeRule('notion:create_page'), true);
  assert.equal(removeRule('notion:create_page'), false);
  assert.equal(removeRule('notion'), true);
});

test('rules: capped', () => {
  for (let i = 0; i < MAX_RULES; i++) assert.equal(setRule(`s${i}`, 'block'), null);
  assert.match(setRule('one-more', 'block')!, /At most/);
  for (let i = 0; i < MAX_RULES; i++) removeRule(`s${i}`);
});

test('approval card: Always/Never buttons save the rule; Always only when offered', async () => {
  let sent: Button[][] = [];
  initApprovals({ send: async (_t, b) => { sent = b; return 1; }, edit: async () => {} });
  const saved: string[] = [];
  const p = requestApproval({ title: 'Use notion: create page' }, undefined, 5000, {
    always: () => { saved.push('always'); return null; }, never: () => { saved.push('never'); return null; },
  });
  await new Promise(r => setImmediate(r));
  const flat = sent.flat().map(b => b.text);
  assert.deepEqual(flat, ['✅ Approve', '❌ Reject', '♾ Always', '🚫 Never']);
  assert.equal(resolveApproval(sent[1]![0]!.data), true);
  assert.equal(await p, 'approved');
  assert.deepEqual(saved, ['always']);

  // Never-list call: no Always button; a forged "a" counts as a plain approve.
  const q = requestApproval({ title: 'Use slack: send message' }, undefined, 5000, { never: () => { saved.push('never'); return null; } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(sent.flat().map(b => b.text), ['✅ Approve', '❌ Reject', '🚫 Never']);
  const id = /^ap:([0-9a-f]{12}):/.exec(sent[0]![0]!.data)![1];
  assert.equal(resolveApproval(`ap:${id}:a`), true);
  assert.equal(await q, 'approved');
  assert.deepEqual(saved, ['always']);

  const r = requestApproval({ title: 'x' }, undefined, 5000, { never: () => { saved.push('never'); return null; } });
  await new Promise(r2 => setImmediate(r2));
  assert.equal(resolveApproval(sent[1]![0]!.data), true);
  assert.equal(await r, 'rejected');
  assert.deepEqual(saved, ['always', 'never']);

  // A rule that cannot be saved says so on the card.
  const edits: string[] = [];
  initApprovals({ send: async (_t, b) => { sent = b; return 1; }, edit: async (_m, t) => { edits.push(t); } });
  const f = requestApproval({ title: 'y' }, undefined, 5000, { always: () => 'At most 100 rules.', never: () => null });
  await new Promise(r2 => setImmediate(r2));
  assert.equal(resolveApproval(sent[1]![0]!.data), true);
  assert.equal(await f, 'approved');
  await new Promise(r2 => setImmediate(r2));
  assert.match(edits.at(-1)!, /Approved once \(rule not saved: At most 100 rules\.\)/);
  initApprovals(null);
});

test('set_rule: replacing a block with ask needs the owner, like removing it', async () => {
  const { ruleTools } = await import('../src/rules.js');
  const { createRunState } = await import('../src/types.js');
  initApprovals(null);  // no notifier: every card is rejected
  setRule('notion:delete_page', 'block');
  const setTool = ruleTools(createRunState()).find(t => t.name === 'set_rule')!;
  const out = await (setTool as any).handler({ target: 'notion:delete_page', action: 'ask' }, {});
  assert.match(out.content[0].text, /did not confirm/);
  assert.equal(ruleFor('notion', 'delete_page'), 'block');
  removeRule('notion:delete_page');
});
