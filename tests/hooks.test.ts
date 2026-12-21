import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/store.js';
import { createHooks } from '../src/hooks.js';
import { createRunState } from '../src/types.js';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';

let tmp: string;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cakeagent-hooks-'));
  initDb(tmp);
});
after(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

async function runBash(command: string) {
  const state = createRunState();
  const hooks = createHooks(state, join(tmp, 'workspace'), join(tmp, 'data'));
  const matcher = hooks.PreToolUse.find(h => h.matcher === '^Bash$');
  assert.ok(matcher);
  const hook = matcher.hooks[0];
  assert.ok(hook);
  return hook({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    session_id: 'test',
    transcript_path: '',
    cwd: join(tmp, 'workspace'),
  } as unknown as HookInput);
}

test('hooks: plain Bash is allowed in the workspace', async () => {
  const main = await runBash('ls') as any;
  assert.equal(main.hookSpecificOutput?.permissionDecision, 'allow');
});

test('hooks: a document scan reads its document and nothing else', async () => {
  const state = createRunState();
  state.allowedTools = ['Read'];
  state.readOnlyPath = join(tmp, 'data/downloads/invoice.png');
  const hook = createHooks(state, join(tmp, 'workspace'), join(tmp, 'data')).PreToolUse.find(h => h.matcher === '^Read$')!.hooks[0]!;
  const read = async (file_path: string) => (await hook({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path }, session_id: 't', transcript_path: '', cwd: tmp } as unknown as HookInput)
    ) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal((await read(state.readOnlyPath)).hookSpecificOutput.permissionDecision, 'allow');
  assert.equal((await read('../data/downloads/invoice.png')).hookSpecificOutput.permissionDecision, 'allow');
  assert.equal((await read(join(tmp, 'data/downloads/other.png'))).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal((await read('notes.md')).hookSpecificOutput.permissionDecision, 'deny');
});

test('hooks: recursive reads never start above the data folder or at home', async () => {
  const { findBashDeny } = await import('../src/hooks.js');
  const ws = join(tmp, 'workspace'), data = join(tmp, 'data');
  for (const cmd of [`grep -r x ${tmp}`, 'grep -r x ..', `find ${tmp} -name x`]) assert.ok(findBashDeny(cmd, ws, data), cmd);
  for (const cmd of ['grep -r x .', 'grep -r x', 'cd notes && grep -r x .', `ls ${data}/downloads`]) assert.equal(findBashDeny(cmd, ws, data), null, cmd);
  // By default home is the install folder: `~` must count as a path.
  const home = process.env.HOME;
  process.env.HOME = process.cwd();
  try {
    for (const cmd of ['grep -r x ~', 'grep -r x ~cakeagent', 'cd ~ && grep -r x', 'cd && grep -r x', 'cd; grep -r x .']) assert.ok(findBashDeny(cmd, ws, data), cmd);
  } finally { process.env.HOME = home; }
});
