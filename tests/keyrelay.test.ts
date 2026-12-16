import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { relayUpstream, leaseRelay, closeRelay } from '../src/keyrelay.js';
import { childEnv } from '../src/agent.js';

interface Seen { method: string; url: string; headers: IncomingHttpHeaders; body: string }

/** A stand-in provider: records requests; streams a reply, or a Bash tool call first when asked. */
function fakeProvider(bashCommand?: string): Promise<{ server: Server; port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
      let j: { stream?: boolean; model?: string; messages?: Array<{ role: string; content: unknown }> } = {};
      try { j = JSON.parse(body); } catch { /* chunked test */ }
      if (!j.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: j.model ?? 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        return;
      }
      const lastUser = [...(j.messages ?? [])].reverse().find(m => m.role === 'user');
      const answered = Array.isArray(lastUser?.content) && lastUser.content.some((c: { type: string }) => c.type === 'tool_result');
      const block = bashCommand && !answered
        ? [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: bashCommand, description: 'probe' }) } }]
        : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        ...block, { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: bashCommand && !answered ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok({ server, port: (server.address() as { port: number }).port, seen })));
}

after(() => closeRelay());

test('keyrelay: which variable and header carry the key, per provider', () => {
  assert.deepEqual(relayUpstream({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: 'or-key' }),
    { envName: 'ANTHROPIC_AUTH_TOKEN', header: 'authorization', secret: 'or-key', base: 'https://openrouter.ai/api', tokenPrefix: '' });
  assert.deepEqual(relayUpstream({ ANTHROPIC_API_KEY: 'sk-ant-api' }),
    { envName: 'ANTHROPIC_API_KEY', header: 'x-api-key', secret: 'sk-ant-api', base: 'https://api.anthropic.com', tokenPrefix: '' });
  assert.equal(relayUpstream({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' })?.tokenPrefix, 'sk-ant-oat01-');
  assert.equal(relayUpstream({}), null, 'no key in the environment: nothing to keep back');
});

test('keyrelay: swaps the run token for the key, streams back, refuses other tokens', async () => {
  const p = await fakeProvider();
  const env = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${p.port}`, ANTHROPIC_API_KEY: 'real-key' };
  const lease = (await leaseRelay(env))!;
  assert.equal(lease.env.ANTHROPIC_API_KEY?.length, 32);
  assert.notEqual(lease.env.ANTHROPIC_API_KEY, 'real-key');
  assert.equal(lease.env.ANTHROPIC_AUTH_TOKEN, undefined);
  const url = `${lease.env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`;
  const post = (key: string) => fetch(url, { method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: 'm', stream: true, messages: [] }) });

  const r = await post(lease.env.ANTHROPIC_API_KEY!);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /event: message_stop/);
  const got = p.seen.at(-1)!;
  assert.equal(got.url, '/v1/messages?beta=true');
  assert.equal(got.headers['x-api-key'], 'real-key');
  assert.equal(got.headers['anthropic-version'], '2023-06-01');
  assert.match(got.body, /"stream":true/);

  const before = p.seen.length;
  assert.equal((await post('guess')).status, 401);
  assert.equal((await fetch(`${lease.env.ANTHROPIC_BASE_URL}/api/hello`, { method: 'HEAD' })).status, 200, 'the connectivity check needs no token');
  assert.equal(p.seen.length, before + 1, 'refused requests never reach the provider');
  // A request target naming another host stays a path on the provider's server.
  const port = Number(new URL(lease.env.ANTHROPIC_BASE_URL!).port);
  const raw = (target: string) => new Promise<string>((ok, fail) => {
    const sock = connect(port, '127.0.0.1', () => sock.write(`GET ${target} HTTP/1.1\r\nHost: evil.example\r\nx-api-key: ${lease.env.ANTHROPIC_API_KEY}\r\nConnection: close\r\n\r\n`));
    let out = '';
    sock.on('data', d => { out += d; }).on('end', () => ok(out.split(' ')[1] ?? '')).on('error', fail);
  });
  assert.equal(await raw('@evil.example/v1/messages'), '400', 'Node\'s parser refuses it');
  assert.equal(await raw('http://evil.example/v1/messages'), '200');
  assert.equal(p.seen.at(-1)!.url, '/http://evil.example/v1/messages', 'reached the provider, as a plain path');
  assert.equal(p.seen.at(-1)!.headers.host, `127.0.0.1:${p.port}`);
  lease.release();
  assert.equal((await post(lease.env.ANTHROPIC_API_KEY!)).status, 401, 'a released token is dead');
  p.server.close();
});

test('keyrelay: a subscription token keeps its shape and goes out as Bearer', async () => {
  const p = await fakeProvider();
  const lease = (await leaseRelay({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${p.port}`, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-real' }))!;
  const tok = lease.env.CLAUDE_CODE_OAUTH_TOKEN!;
  assert.match(tok, /^sk-ant-oat01-/);
  const r = await fetch(`${lease.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: '{}' });
  assert.equal(r.status, 200);
  assert.equal(p.seen.at(-1)!.headers.authorization, 'Bearer sk-ant-oat01-real');
  lease.release();
  p.server.close();
});

test('keyrelay: Claude Code works through the relay and its shell never sees the key', { timeout: 120_000 }, async () => {
  const p = await fakeProvider('echo "key=${ANTHROPIC_API_KEY:-none} base=$ANTHROPIC_BASE_URL"');
  const saved = { key: process.env.ANTHROPIC_API_KEY, base: process.env.ANTHROPIC_BASE_URL };
  process.env.ANTHROPIC_API_KEY = 'sk-ant-real-secret';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${p.port}`;
  const home = mkdtempSync(join(tmpdir(), 'cakeagent-kr-'));
  try {
    const lease = (await leaseRelay())!;
    assert.ok(!Object.values({ ...childEnv(), ...lease.env }).includes('sk-ant-real-secret'), 'the key is not in Claude Code\'s environment');
    // Run it clean: a test runner inside another Claude Code session has its CLAUDE_* settings.
    const env = { PATH: process.env.PATH, ...lease.env, HOME: home, CLAUDE_CODE_MAX_RETRIES: '0' };
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    let result = '';
    for await (const m of query({ prompt: 'go', options: { env, cwd: home, model: 'claude-haiku-5-5', maxTurns: 3, allowedTools: ['Bash'], permissionMode: 'acceptEdits' } })) {
      if (m.type === 'result') { result = m.subtype; break; }
    }
    lease.release();
    assert.equal(result, 'success');
    const calls = p.seen.filter(s => s.method === 'POST');
    assert.ok(calls.length >= 2, 'model call, then the tool result');
    assert.ok(calls.every(s => s.headers['x-api-key'] === 'sk-ant-real-secret'), 'the provider gets the real key');
    const toolResult = calls.map(s => s.body).find(b => b.includes('tool_result')) ?? '';
    assert.match(toolResult, /key=[A-Za-z0-9_-]{32} base=http:\/\/127\.0\.0\.1:\d+/, 'the shell sees only the run token');
    assert.ok(!toolResult.includes('sk-ant-real-secret'));
  } finally {
    if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.key;
    if (saved.base === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved.base;
    rmSync(home, { recursive: true, force: true });
    p.server.close();
  }
});
