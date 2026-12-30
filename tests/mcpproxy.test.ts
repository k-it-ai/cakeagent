// External MCP servers under the privilege split: relayed by the orchestrator,
// started as their own user with only their own variables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { userInfo } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { closeRelays, mcpSudoArgs, mcpUser, parseConf, relayServers } from '../src/mcpproxy.js';

test('mcp user name is validated', () => {
  assert.equal(mcpUser({ CAKEAGENT_MCP_USER: 'cakeagent-mcp' }), 'cakeagent-mcp');
  assert.equal(mcpUser({ CAKEAGENT_MCP_USER: 'root; id' }), null);
  assert.equal(mcpUser({}), null);
});

test('mcp config entries: stdio and remote accepted, anything odd refused', () => {
  assert.deepEqual(parseConf({ command: 'npx', args: ['-y', 'pkg'], env: { A_TOKEN: 'x' } }),
    { command: 'npx', args: ['-y', 'pkg'], env: { A_TOKEN: 'x' } });
  assert.deepEqual(parseConf({ type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer x' } }),
    { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer x' } });
  for (const bad of [null, [], { command: '' }, { command: 'npx', args: [1] }, { command: 'npx', env: { 'A=B': 'x' } },
    { command: 'npx', env: { A: 1 } }, { type: 'http', url: 'file:///etc/passwd' }, { type: 'ws', url: 'wss://x' }]) {
    assert.equal(parseConf(bad), null, JSON.stringify(bad));
  }
});

test('mcp sudo argv carries variable names, never values', () => {
  const args = mcpSudoArgs('cakeagent-mcp', { command: 'npx', args: ['-y', 'pkg'], env: { GMAIL_TOKEN: 'secret-value' } }, '/usr/bin:/bin');
  assert.deepEqual(args, ['-n', '-H', '-u', 'cakeagent-mcp', '--preserve-env=GMAIL_TOKEN', '--',
    '/usr/bin/env', 'PATH=/usr/bin:/bin', 'npx', '-y', 'pkg']);
  assert.ok(!args.join(' ').includes('secret-value'));
  assert.ok(!mcpSudoArgs('u', { command: 'node' }, '/bin').some(a => a.startsWith('--preserve-env')));
});

// Needs sudo without a password (root in CI containers); skipped elsewhere.
const canSudo = spawnSync('sudo', ['-n', 'true']).status === 0;

test('relay: tools of a stdio server reach the agent, the server sees only its own variables', { skip: !canSudo && 'needs passwordless sudo' }, async () => {
  const user = userInfo().username;
  const fixture = resolve('tests/fixtures/echo-mcp.mjs');
  const saved = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'orchestrator-secret';
  try {
    type Relay = Record<string, McpSdkServerConfigWithInstance>;
    const servers = relayServers({
      echo: { command: 'node', args: [fixture], env: { ECHO_TOKEN: 't0k' } },
      broken: { command: 42 },
    }, user) as Relay;
    assert.deepEqual(Object.keys(servers), ['echo']);
    assert.equal(servers.echo.type, 'sdk');

    const connectRun = async (instance: typeof servers.echo.instance) => {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await instance.connect(a);
      const c = new Client({ name: 'test', version: '1' });
      await c.connect(b);
      return c;
    };
    const c = await connectRun(servers.echo.instance);
    const names = (await c.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual(names, ['echo', 'whoami']);
    const r = await c.callTool({ name: 'echo', arguments: { text: 'hi' } }) as { content: Array<{ text: string }> };
    assert.equal(r.content[0].text, 'echo:hi');
    const who = JSON.parse((await c.callTool({ name: 'whoami', arguments: {} }) as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(who.user, user);
    assert.equal(who.token, 't0k');
    assert.equal(who.secret, null, 'orchestrator variables must not reach the server');
    await c.close();

    // A second run gets a fresh relay on the same server process.
    const again = relayServers({ echo: { command: 'node', args: [fixture], env: { ECHO_TOKEN: 't0k' } } }, user) as Relay;
    const c2 = await connectRun(again.echo.instance);
    const who2 = JSON.parse((await c2.callTool({ name: 'whoami', arguments: {} }) as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(who2.token, 't0k');
    await c2.close();

    // A changed entry starts a new process with the new variables.
    const changed = relayServers({ echo: { command: 'node', args: [fixture], env: { ECHO_TOKEN: 'new' } } }, user) as Relay;
    const c3 = await connectRun(changed.echo.instance);
    const who3 = JSON.parse((await c3.callTool({ name: 'whoami', arguments: {} }) as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(who3.token, 'new');
    await c3.close();
  } finally {
    await closeRelays();
    if (saved === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved;
  }
});
