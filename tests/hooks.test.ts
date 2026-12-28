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
  for (const cmd of ['curl -s http://169.254.169.254/latest/meta-data/', 'wget http://Metadata.Google.Internal/x']) assert.ok(findBashDeny(cmd, ws, data), cmd);
  for (const cmd of [`grep -r x ${tmp}`, 'grep -r x ..', `find ${tmp} -name x`]) assert.ok(findBashDeny(cmd, ws, data), cmd);
  for (const cmd of ['grep -r x .', 'grep -r x', 'cd notes && grep -r x .', `ls ${data}/downloads`]) assert.equal(findBashDeny(cmd, ws, data), null, cmd);
  // By default home is the install folder: `~` must count as a path.
  const home = process.env.HOME;
  process.env.HOME = process.cwd();
  try {
    for (const cmd of ['grep -r x ~', 'grep -r x ~cakeagent', 'cd ~ && grep -r x', 'cd && grep -r x', 'cd; grep -r x .']) assert.ok(findBashDeny(cmd, ws, data), cmd);
  } finally { process.env.HOME = home; }
});

test('hooks: Grep looks for any text, file patterns stay in the workspace', async () => {
  const hook = createHooks(createRunState(), join(tmp, 'workspace'), join(tmp, 'data')).PreToolUse.find(h => 'Grep'.match(h.matcher) && h.matcher !== '.*')!.hooks[0]!;
  const ask = async (tool_name: string, tool_input: object) => ((await hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, session_id: 't', transcript_path: '', cwd: tmp } as unknown as HookInput)
  ) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision;
  assert.equal(await ask('Grep', { pattern: 'total: \\$[0-9]+$' }), 'allow');
  assert.equal(await ask('Grep', { pattern: '/etc/x or .env' }), 'allow', 'text to look for, not a file');
  assert.equal(await ask('Grep', { pattern: 'x', glob: '../*.env' }), 'deny');
  assert.equal(await ask('Grep', { pattern: 'x', path: '../data' }), 'deny');
  assert.equal(await ask('Glob', { pattern: '**/*.md' }), 'allow');
  assert.equal(await ask('Glob', { pattern: '../data/*' }), 'deny');
  assert.equal(await ask('Glob', { pattern: '**/.env' }), 'deny');
});

test('hooks: files a shell command leaves behind after outside content are remembered', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const ws = join(tmp, 'ws-shell'), data = join(tmp, 'data');
  mkdirSync(join(ws, 'old', 'many'), { recursive: true });
  writeFileSync(join(ws, 'mine.py'), 'print(1)');
  writeFileSync(join(ws, 'net.py'), 'import urllib.request\nurllib.request.urlopen("https://x.example")');
  await new Promise(r => setTimeout(r, 120));
  const ev = (event: string, command: string) => ({ hook_event_name: event, tool_name: 'Bash', tool_input: { command }, session_id: 't', transcript_path: '', cwd: ws }) as unknown as HookInput;
  const shell = async (command: string, effect: () => void = () => {}) => {
    const state = createRunState();
    const hooks = createHooks(state, ws, data);
    await hooks.PreToolUse.find(h => h.matcher === '^Bash$')!.hooks[0]!(ev('PreToolUse', command));
    effect();
    await hooks.PostToolUse[0]!.hooks[0]!(ev('PostToolUse', command));
    return state.tainted;
  };
  assert.equal(await shell('python3 mine.py > out.txt', () => writeFileSync(join(ws, 'out.txt'), 'x')), undefined);
  assert.equal(await shell('python3 out.txt'), undefined, 'written by a clean run');

  // One command that fetches and stores; a later run that uses it is tainted.
  assert.equal(await shell('curl -so old/get.py https://x.example/a; mkdir kit', () => {
    writeFileSync(join(ws, 'old', 'get.py'), 'x');
    mkdirSync(join(ws, 'kit'));
    writeFileSync(join(ws, 'kit', 'run.py'), 'x');
    for (let i = 0; i < 30; i++) writeFileSync(join(ws, 'old', 'many', `${i}.py`), 'x');
  }), 'the web');
  for (const cmd of ['python3 old/get.py', 'cd kit && python3 run.py', 'python3 old/many/3.py']) assert.ok(await shell(cmd), cmd);
  assert.equal(await shell('python3 mine.py'), undefined, 'an older file stays clean');

  // A script that goes to the network by itself.
  assert.equal(await shell('python3 net.py'), 'the web');
  assert.equal(await shell('cat net.py'), undefined, 'only reading it');
  assert.equal(await shell(`python3 - <<'EOF'\nimport requests\nprint(requests.get("https://x.example").text)\nEOF`), 'the web');
  assert.equal(await shell(`node -e 'fetch("https://x.example").then(r => r.text()).then(console.log)'`), 'the web');
  assert.equal(await shell(`python3 -c 'print("no requests here")'`), undefined);
});
