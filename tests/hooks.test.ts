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
  const hooks = createHooks(state, join(tmp, 'groups'), join(tmp, 'data'));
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
    cwd: join(tmp, 'groups', 'main'),
  } as unknown as HookInput);
}

test('hooks: plain Bash is allowed in the workspace', async () => {
  const main = await runBash('ls') as any;
  assert.equal(main.hookSpecificOutput?.permissionDecision, 'allow');
});
