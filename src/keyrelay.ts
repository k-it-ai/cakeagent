// The model key stays in the orchestrator. Claude Code, and so every shell
// command and script it runs, gets a random token that is valid for one run
// and a loopback base URL; this relay swaps the token for the real key on the
// way to the provider. A leaked token is useless once the run ends.
//
// Claude Code sends its credential in exactly one header: x-api-key for an API
// key, "Authorization: Bearer" for OpenRouter and for a subscription token
// (checked against a local fake API for all three).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { detectProvider } from './provider.js';
import { log } from './logger.js';

export interface Upstream {
  envName: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN' | 'CLAUDE_CODE_OAUTH_TOKEN';
  header: 'x-api-key' | 'authorization';
  secret: string;
  base: string;
  /** Claude Code checks the shape of a subscription token. */
  tokenPrefix: string;
}

/** Where the real key goes, or null when there is no key in the environment to keep back. */
export function relayUpstream(env: NodeJS.ProcessEnv = process.env): Upstream | null {
  const provider = detectProvider(env);
  const anthropic = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  if (provider === 'openrouter' && env.ANTHROPIC_AUTH_TOKEN) {
    return { envName: 'ANTHROPIC_AUTH_TOKEN', header: 'authorization', secret: env.ANTHROPIC_AUTH_TOKEN, base: anthropic, tokenPrefix: '' };
  }
  if (provider === 'api' && env.ANTHROPIC_API_KEY) {
    return { envName: 'ANTHROPIC_API_KEY', header: 'x-api-key', secret: env.ANTHROPIC_API_KEY, base: anthropic, tokenPrefix: '' };
  }
  if (provider === 'subscription' && env.CLAUDE_CODE_OAUTH_TOKEN) {
    return { envName: 'CLAUDE_CODE_OAUTH_TOKEN', header: 'authorization', secret: env.CLAUDE_CODE_OAUTH_TOKEN, base: anthropic, tokenPrefix: 'sk-ant-oat01-' };
  }
  return null;
}

/** Every variable that may hold a model credential: never handed to Claude Code as is. */
export const CREDENTIAL_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;

const MAX_BODY = 64 * 1024 * 1024;
// Hop-by-hop, recomputed or credential headers: never copied across.
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'accept-encoding',
  'proxy-authorization', 'proxy-connection', 'te', 'upgrade', 'x-api-key', 'authorization']);
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding']);

const tokens = new Set<string>();
let server: Server | null = null;
let listening: Promise<number> | null = null;
let upstream: Upstream | null = null;

function presented(req: IncomingMessage, up: Upstream): string {
  const v = req.headers[up.header];
  const s = Array.isArray(v) ? v[0] ?? '' : v ?? '';
  return up.header === 'authorization' ? s.replace(/^Bearer\s+/i, '') : s;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error('request too large');
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const up = upstream;
  if (!up) throw new Error('relay has no upstream');
  // Claude Code's connectivity check carries no credential.
  const hello = req.method === 'HEAD' && req.url === '/api/hello';
  if (!hello && !tokens.has(presented(req, up))) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid relay token"}}');
    return;
  }
  // The path is appended to the provider's base, so "@host/…" or "http://…"
  // would move the real key to another server.
  const target = req.url?.startsWith('/') ? new URL(up.base + req.url) : null;
  if (!target || target.origin !== new URL(up.base).origin) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"type":"error","error":{"type":"invalid_request_error","message":"bad path"}}');
    return;
  }
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined && !DROP_REQUEST.has(k)) headers[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  if (!hello) headers[up.header] = up.header === 'authorization' ? `Bearer ${up.secret}` : up.secret;
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });
  const r = await fetch(target, {
    method: req.method, headers, body: body?.length ? new Uint8Array(body) : undefined, redirect: 'manual', signal: abort.signal,
  });
  const out: Record<string, string> = {};
  r.headers.forEach((v, k) => { if (!DROP_RESPONSE.has(k)) out[k] = v; });
  res.writeHead(r.status, out);
  if (r.body) for await (const chunk of r.body) res.write(chunk);
  res.end();
}

function start(): Promise<number> {
  server = createServer((req, res) => {
    handle(req, res).catch(err => {
      if ((err as Error).name !== 'AbortError') log.warn({ context: 'keyrelay', err: (err as Error).message }, 'Relay request failed');
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"api_error","message":"relay could not reach the provider"}}');
    });
  });
  return new Promise((ok, fail) => {
    server!.once('error', fail);
    server!.listen(0, '127.0.0.1', () => {
      const a = server!.address();
      ok(typeof a === 'object' && a ? a.port : 0);
    });
  });
}

export interface RelayLease {
  /** Environment for Claude Code: base URL and token; the other credential variables removed. */
  env: Record<string, string | undefined>;
  release(): void;
}

/**
 * A token for one run. Null when the environment holds no key to keep back
 * (Claude Code then authenticates on its own, as before).
 */
export async function leaseRelay(env: NodeJS.ProcessEnv = process.env): Promise<RelayLease | null> {
  const up = relayUpstream(env);
  if (!up) return null;
  upstream = up;
  listening ??= start();
  const port = await listening;
  const token = up.tokenPrefix + randomBytes(24).toString('base64url');
  tokens.add(token);
  const out: Record<string, string | undefined> = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` };
  for (const name of CREDENTIAL_ENV) out[name] = undefined;
  out[up.envName] = token;
  return { env: out, release: () => { tokens.delete(token); } };
}

/** For tests. */
export async function closeRelay(): Promise<void> {
  tokens.clear();
  const s = server;
  server = null;
  listening = null;
  upstream = null;
  if (s) await new Promise<void>(ok => s.close(() => ok()));
}
