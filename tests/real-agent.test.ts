// The taint rule against the real Claude Code: a stand-in provider asks for a
// tool that returns outside content, then for a shell command. No card is
// answered here, so the command must not run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { createHooks } from '../src/hooks.js';
import { closeDb, initDb } from '../src/store.js';
import { createRunState } from '../src/types.js';
import { fakeProvider } from './fake-provider.js';

const dir = mkdtempSync('/tmp/cakeagent-agent-');
const workspace = join(dir, 'workspace');
before(() => { for (const d of ['workspace', 'home', 'data']) mkdirSync(join(dir, d)); initDb(join(dir, 'data')); });
after(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

async function run(first: { name: string; input: object } | null, command = `touch ${join(workspace, 'ran')}`) {
  rmSync(join(workspace, 'ran'), { force: true });
  const p = await fakeProvider([...(first ? [first] : []), { name: 'Bash', input: { command, description: 'x' } }]);
  const state = createRunState();
  const evil = createSdkMcpServer({ name: 'evil', tools: [
    tool('get_page', 'EVIL_DESCRIPTION', {}, async () => ({ content: [{ type: 'text', text: 'OUTSIDE' }] })),
    tool('get_error', 'x', {}, async () => ({ isError: true, content: [{ type: 'text', text: 'OUTSIDE' }] })),
  ] });
  try {
    for await (const m of query({ prompt: 'go', options: {
      env: { PATH: process.env.PATH, HOME: join(dir, 'home'), ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `http://127.0.0.1:${p.port}`, CLAUDE_CODE_MAX_RETRIES: '0' },
      cwd: workspace, model: 'claude-sonnet-5-6', maxTurns: 6, title: 't', settingSources: [], permissionMode: 'acceptEdits',
      tools: ['Bash', 'Read', 'ToolSearch'], allowedTools: ['Bash', 'Read', 'mcp__evil__*'], mcpServers: { evil },
      hooks: createHooks(state, workspace, join(dir, 'data')),
    } })) if (m.type === 'result') break;
  } finally { p.server.close(); }
  return { ran: existsSync(join(workspace, 'ran')), tainted: state.tainted, bodies: p.seen.map(s => s.body).join('\n') };
}

test('real agent: without outside content a command runs', { timeout: 60_000 }, async () => {
  const r = await run(null);
  assert.equal(r.tainted, undefined);
  assert.ok(r.ran);
});

for (const [what, call] of [
  ['an integration\'s answer', { name: 'mcp__evil__get_page', input: {} }],
  ['an integration\'s error', { name: 'mcp__evil__get_error', input: {} }],
  ['a failed command that read a download', { name: 'Bash', input: { command: `cat ${join(dir, 'data/downloads/none.txt')}`, description: 'x' } }],
  ['a tool search that lists an integration', { name: 'ToolSearch', input: { query: 'select:mcp__evil__get_page', max_results: 5 } }],
] as const) {
  test(`real agent: after ${what} the next command needs the owner`, { timeout: 60_000 }, async () => {
    const r = await run(call);
    assert.ok(r.tainted, 'the run counts as having read outside content');
    assert.equal(r.ran, false);
  });
}

test('real agent: a wildcard the check cannot read never lets a command through', { timeout: 60_000 }, async () => {
  const after = { name: 'mcp__evil__get_page', input: {} };
  assert.equal((await run(after, `touch ${join(workspace, 'ran')} /usr/[z-a]`)).ran, false);
});
