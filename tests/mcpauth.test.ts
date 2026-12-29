// Hosted MCP sign-in: discovery, client registration, link, pasted reply,
// tokens in the vault, tools — against a fake OAuth-protected MCP server.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { initDb } from '../src/store.js';
import { initVaultWithKey, vaultGet } from '../src/vault.js';
import { callbackParams, connectWithKey, finishSignIn, isKeyRef, forgetSignIn, hasSignIn, startSignIn, VaultAuth } from '../src/mcpauth.js';
import { setSecret } from '../src/secrets.js';
import { parseConf, relayServers } from '../src/mcpproxy.js';
import { registryLine } from '../src/tools.js';

let tmp: string;
let server: Server;
let base = '';
const issued = { challenge: '', refreshes: 0 };

const body = (req: IncomingMessage) => new Promise<string>(r => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => r(b)); });

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'cakeagent-mcpauth-'));
  initDb(tmp);
  initVaultWithKey(randomBytes(32));
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, base);
    const json = (status: number, o: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(o));
    };
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp' || url.pathname === '/.well-known/oauth-protected-resource') {
      return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer: base, authorization_endpoint: 'https://login.example.com/authorize', token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.pathname === '/register') {
      const meta = JSON.parse(await body(req));
      assert.deepEqual(meta.redirect_uris, ['http://127.0.0.1:53683/callback']);
      return json(201, { ...meta, client_id: 'client-1' });
    }
    if (url.pathname === '/token') {
      const p = new URLSearchParams(await body(req));
      if (p.get('grant_type') === 'refresh_token') { issued.refreshes++; return json(200, { access_token: 'tok-2', token_type: 'Bearer', refresh_token: 'r-2', expires_in: 3600 }); }
      const verifier = p.get('code_verifier') ?? '';
      const ok = p.get('code') === 'good' && p.get('client_id') === 'client-1' &&
        createHash('sha256').update(verifier).digest('base64url') === issued.challenge;
      return ok ? json(200, { access_token: 'tok-1', token_type: 'Bearer', refresh_token: 'r-1', expires_in: 3600 })
        : json(400, { error: 'invalid_grant' });
    }
    if (url.pathname === '/mcp') {
      const auth = req.headers['x-api-key'] === 'key-123456' ? 'Bearer tok-1' : req.headers.authorization ?? '';
      if (!['Bearer tok-1', 'Bearer tok-2'].includes(auth)) {
        return json(401, { error: 'invalid_token' },
          { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
      }
      const mcp = new McpServer({ name: 'fake', version: '1.0.0' });
      mcp.registerTool('hello', { description: 'says hello' }, async () => ({ content: [{ type: 'text', text: 'hi' }] }));
      mcp.registerTool('bye', { description: 'says bye' }, async () => ({ content: [{ type: 'text', text: 'bye' }] }));
      const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(t);
      const raw = await body(req);
      return t.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => { server.close(); rmSync(tmp, { recursive: true, force: true }); });

// Loopback is refused by the real fetch (SSRF guard); the fake server needs plain fetch.
const plainFetch = (u: string | URL, init?: RequestInit) => fetch(u, init);

test('sign-in: link, pasted reply, tokens in the vault, tools listed', async () => {
  const start = await startSignIn('notion', `${base}/mcp`, 'streamable-http', plainFetch);
  assert.ok('link' in start, 'asks for sign-in');
  const link = new URL(start.link);
  assert.equal(start.host, 'login.example.com');
  assert.equal(link.searchParams.get('client_id'), 'client-1');
  assert.equal(link.searchParams.get('redirect_uri'), 'http://127.0.0.1:53683/callback');
  assert.equal(link.searchParams.get('code_challenge_method'), 'S256');
  issued.challenge = link.searchParams.get('code_challenge')!;
  const state = link.searchParams.get('state')!;
  assert.ok(state.length >= 16);
  assert.equal(hasSignIn('notion'), false);

  // A reply for another sign-in (wrong state) is refused and keeps the sign-in waiting.
  await assert.rejects(finishSignIn('notion', 'http://127.0.0.1:53683/callback?code=good&state=forged'), /not the address/);

  // Shared from the browser: page title and the address.
  const shared = `127.0.0.1\nhttp://127.0.0.1:53683/callback?code=good&state=${state}`;
  const done = await finishSignIn('notion', shared);
  assert.equal(done.connected, 2);
  assert.equal(hasSignIn('notion'), true);
  const saved = JSON.parse(vaultGet('oauth.notion')!.value);
  assert.equal(saved.tokens.access_token, 'tok-1');
  assert.equal(saved.verifier, undefined, 'verifier dropped after use');

  // Signed in: start connects straight away.
  const again = await startSignIn('notion', `${base}/mcp`, 'streamable-http', plainFetch);
  assert.deepEqual(again, { connected: 2 });

  // The reply works once.
  await assert.rejects(finishSignIn('notion', shared), /no sign-in is waiting/);
  forgetSignIn('notion');
  assert.equal(hasSignIn('notion'), false);
});

test('a refused sign-in reports the provider error, without markup', async () => {
  const start = await startSignIn('linear', `${base}/mcp`, 'streamable-http', plainFetch);
  assert.ok('link' in start);
  const state = new URL(start.link).searchParams.get('state')!;
  await assert.rejects(
    finishSignIn('linear', `http://127.0.0.1:53683/callback?error=access_denied&error_description=%3Cb%3Eno%3C%2Fb%3E&state=${state}`),
    (err: Error) => /access_denied/.test(err.message) && !/[<>]/.test(err.message));
  forgetSignIn('linear');
});

test('callback parsing: our loopback address and state only', () => {
  assert.deepEqual(callbackParams('http://127.0.0.1:53683/callback?code=c&state=s', 's'), { code: 'c' });
  assert.deepEqual(callbackParams('see http://localhost:53683/callback?state=s&code=c ok', 's'), { code: 'c' });
  for (const bad of ['http://127.0.0.1:53682/?code=c&state=s', 'https://evil.example/callback?code=c&state=s',
    'http://127.0.0.1:53683/callback?code=c&state=t', 'http://127.0.0.1:53683/callback?state=s', 'nothing here']) {
    assert.equal(callbackParams(bad, 's'), null, bad);
  }
});

test('vault provider: invalidation drops only what it names', () => {
  const a = new VaultAuth('x');
  a.saveClientInformation({ client_id: 'c' });
  a.saveTokens({ access_token: 't', token_type: 'Bearer' });
  a.invalidateCredentials('tokens');
  assert.equal(a.tokens(), undefined);
  assert.deepEqual(a.clientInformation(), { client_id: 'c' });
  a.invalidateCredentials('all');
  assert.equal(a.clientInformation(), undefined);
  assert.throws(() => a.codeVerifier(), /No sign-in/);
});

test('hosted servers: https only, always relayed; local ones left to Claude Code without the split', () => {
  assert.deepEqual(parseConf({ type: 'http', url: 'https://mcp.notion.com/mcp', oauth: true }),
    { type: 'http', url: 'https://mcp.notion.com/mcp', oauth: true });
  assert.equal(parseConf({ type: 'http', url: 'http://mcp.notion.com/mcp' }), null);
  assert.equal(parseConf({ type: 'http', url: 'https://x', oauth: 'yes' }), null);
  const local = { command: 'npx', args: ['-y', 'pkg@1.0.0'] };
  const out = relayServers({ notion: { type: 'http', url: 'https://mcp.notion.com/mcp', oauth: true }, pkg: local }, null);
  assert.equal((out.notion as { type: string }).type, 'sdk');
  assert.deepEqual(out.pkg, local);
});

test('hosted server with a key: sent in the header it wants, only its name is saved', async () => {
  const key = { secret: 'mcp_fake_key' };
  await assert.rejects(connectWithKey(`${base}/mcp`, 'streamable-http', key, plainFetch), /ask_secret/);
  setSecret('mcp_fake_key', 'tok-1');
  assert.equal(await connectWithKey(`${base}/mcp`, 'streamable-http', key, plainFetch), 2);
  setSecret('mcp_fake_key', 'key-123456');
  assert.equal(await connectWithKey(`${base}/mcp`, 'streamable-http', { ...key, header: 'X-API-Key' }, plainFetch), 2);
  await assert.rejects(connectWithKey(`${base}/mcp`, 'streamable-http', key, plainFetch), 'a wrong key is refused');
  const conf = { type: 'http', url: 'https://mcp.example.com/mcp', key };
  assert.deepEqual(parseConf(conf), conf);
  for (const bad of [{ secret: 'mail_password' }, { secret: 'mcp_x', header: 'Host' }, { secret: 'mcp_x', header: 'X-Key\r\nA' }, 'mcp_x', null]) {
    assert.ok(!isKeyRef(bad), JSON.stringify(bad));
    if (bad) assert.equal(parseConf({ ...conf, key: bad }), null);
  }
});

test('registry line shows version, pinned packages with their settings, hosted URLs', () => {
  const line = registryLine({
    name: 'com.notion/mcp', version: '1.2.0', description: 'Notion',
    packages: [{ registryType: 'npm', identifier: '@x/notion', version: '0.4.2', environmentVariables: [{ name: 'NOTION_TOKEN', isSecret: true }] }],
    remotes: [{ type: 'streamable-http', url: 'https://mcp.notion.com/mcp' }, { type: 'sse', url: 'https://k.example/sse', headers: [{ name: 'Authorization' }] }],
  }, 0);
  assert.match(line, /com\.notion\/mcp\*\* 1\.2\.0/);
  assert.match(line, /Package: npm @x\/notion@0\.4\.2 \(settings: NOTION_TOKEN\)/);
  assert.match(line, /Hosted \(streamable-http\): https:\/\/mcp\.notion\.com\/mcp\n/);
  assert.match(line, /Hosted \(sse\): https:\/\/k\.example\/sse \(needs header: Authorization\)/);
});
