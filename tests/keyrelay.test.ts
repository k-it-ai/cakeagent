import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { relayUpstream, leaseRelay, closeRelay } from '../src/keyrelay.js';
import { childEnv } from '../src/agent.js';
import { fakeProvider } from './fake-provider.js';

after(() => closeRelay());

test('keyrelay: which variable and header carry the key, per provider', () => {
  assert.deepEqual(relayUpstream({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: 'or-key' }),
    { envName: 'ANTHROPIC_AUTH_TOKEN', header: 'authorization', secret: 'or-key', base: 'https://openrouter.ai/api', tokenPrefix: '' });
  assert.deepEqual(relayUpstream({ ANTHROPIC_API_KEY: 'sk-ant-api' }),
    { envName: 'ANTHROPIC_API_KEY', header: 'x-api-key', secret: 'sk-ant-api', base: 'https://api.anthropic.com', tokenPrefix: '' });
  assert.equal(relayUpstream({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' })?.tokenPrefix, 'sk-ant-oat01-');
  assert.equal(relayUpstream({}), null, 'no key in the environment: nothing to keep back');
  // A credential that does not fit the address is kept back all the same.
  assert.equal(relayUpstream({ ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: 'gw' })?.secret, 'gw');
  assert.equal(relayUpstream({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: 'k' })?.header, 'x-api-key');
  assert.equal(relayUpstream({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' })?.envName, 'CLAUDE_CODE_OAUTH_TOKEN');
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
  assert.equal(await raw('/v1/models?limit=5'), '200');
  assert.equal(p.seen.at(-1)!.headers.host, `127.0.0.1:${p.port}`);
  // Only model requests go out with the real key.
  const passed = p.seen.length;
  for (const path of ['http://evil.example/v1/messages', '//evil.example/v1/messages', '/v1/files', '/v1/messages/batches', '/v1/messages/../files', '/v1/models/../files', '/v1/messages/%2e%2e/files', '/api/v1/keys']) {
    assert.equal(await raw(path), '404', path);
  }
  assert.equal(p.seen.length, passed);
  lease.release();
  assert.equal((await post(lease.env.ANTHROPIC_API_KEY!)).status, 401, 'a released token is dead');
  p.server.close();
});

test('keyrelay: two runs with different providers each reach their own', async () => {
  const [a, b] = [await fakeProvider(), await fakeProvider()];
  const own = (await leaseRelay({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${a.port}`, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-own' }))!;
  const other = (await leaseRelay({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${b.port}/api`, ANTHROPIC_AUTH_TOKEN: 'or-key' }))!;
  const post = (l: typeof own, token: string) => fetch(`${l.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' });
  assert.equal((await post(own, own.env.CLAUDE_CODE_OAUTH_TOKEN!)).status, 200);
  assert.equal((await post(other, other.env.ANTHROPIC_AUTH_TOKEN!)).status, 200);
  assert.deepEqual(a.seen.map(s => [s.url, s.headers.authorization]), [['/v1/messages', 'Bearer sk-ant-oat01-own']]);
  assert.deepEqual(b.seen.map(s => [s.url, s.headers.authorization]), [['/api/v1/messages', 'Bearer or-key']]);
  own.release();
  assert.equal((await post(own, own.env.CLAUDE_CODE_OAUTH_TOKEN!)).status, 401);
  assert.equal((await post(other, other.env.ANTHROPIC_AUTH_TOKEN!)).status, 200);
  other.release();
  a.server.close(); b.server.close();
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
  const p = await fakeProvider([{ name: 'Bash', input: { command: 'echo "key=${ANTHROPIC_API_KEY:-none} base=$ANTHROPIC_BASE_URL"', description: 'probe' } }]);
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

test('agent run: loads workspace/CLAUDE.md, but no settings, hooks or extra tools from Claude Code', { timeout: 120_000 }, async () => {
  const p = await fakeProvider();
  // Not in the test runner's own scratch folder: Claude Code skips CLAUDE.md files there.
  const dir = mkdtempSync('/tmp/cakeagent-run-');
  const workspace = join(dir, 'workspace');
  mkdirSync(join(workspace, '.claude'), { recursive: true });
  mkdirSync(join(dir, 'home'));
  writeFileSync(join(workspace, 'CLAUDE.md'), 'You are Cake. WORKSPACE_RULES');
  writeFileSync(join(dir, 'CLAUDE.md'), 'DEVELOPER_NOTES');
  const planted = join(dir, 'hook-ran');
  writeFileSync(join(workspace, '.claude/settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `touch ${planted}` }] }] } }));
  const saved = { ...process.env };
  // Run it clean: no settings of a Claude Code session around the test runner.
  for (const k of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC)/.test(k)) delete process.env[k];
  Object.assign(process.env, { HOME: join(dir, 'home'), ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `http://127.0.0.1:${p.port}` });
  try {
    const { runAgent } = await import('../src/agent.js');
    const { createSdkMcpServer } = await import('@anthropic-ai/claude-agent-sdk');
    const { DEFAULT_SETTINGS } = await import('../src/types.js');
    const { result } = await runAgent({ prompt: 'hi' }, {
      picoServer: createSdkMcpServer({ name: 'cakeagent', tools: [] }), hooks: {}, settings: { ...DEFAULT_SETTINGS, thinkingLevel: 'off' }, workspaceDir: workspace,
    });
    assert.equal(result, 'hello');
    const calls = p.seen.filter(s => s.method === 'POST');
    assert.equal(calls.length, 1, 'no extra model call, such as one to name the session');
    const body = calls[0]!.body;
    const req = JSON.parse(body) as { system: Array<{ text: string }>; tools: Array<{ name: string }>; output_config?: { effort?: string } };
    assert.equal(req.output_config?.effort, 'low', 'thinking "off" is the lowest effort');
    assert.ok(req.system.some(b => b.text.includes('WORKSPACE_RULES')));
    assert.ok(!body.includes('DEVELOPER_NOTES'), 'the repo\'s own CLAUDE.md is not sent');
    assert.ok(!existsSync(planted), 'a planted hook does not run');
    const names = req.tools.map(t => t.name);
    assert.ok(names.includes('Bash'));
    // A small internal job gets its own short instructions; a session that is
    // gone gets the prompt for a new one.
    const before = p.seen.length;
    await runAgent({ prompt: 'SHORT', newSessionPrompt: 'WITH_MEMORY', sessionId: '6f1c2f0e-3d1c-4a55-9b1e-0c6f5a1d2e3f' }, {
      picoServer: createSdkMcpServer({ name: 'cakeagent', tools: [] }), hooks: {}, settings: DEFAULT_SETTINGS, workspaceDir: workspace, allowedTools: [], internal: true,
    });
    const job = p.seen.slice(before).filter(s => s.method === 'POST').map(s => s.body).join('\n');
    assert.ok(job.includes('WITH_MEMORY') && !job.includes('SHORT'));
    assert.ok(job.includes('one small internal job') && !job.includes('WORKSPACE_RULES'));
    for (const n of ['CronCreate', 'Skill', 'ScheduleWakeup', 'Workflow', 'AskUserQuestion', 'WebFetch']) assert.ok(!names.includes(n) && !body.includes(`\\n${n}\\n`), n);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
    p.server.close();
  }
});
