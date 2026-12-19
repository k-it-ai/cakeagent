// The model key stays in the orchestrator. Claude Code, and so every shell
// command and script it runs, gets a random token that is valid for one run
// and a loopback base URL; this relay swaps the token for the real key on the
// way to the provider. A leaked token is useless once the run ends.
//
// Claude Code sends its credential in exactly one header: x-api-key for an API
// key, "Authorization: Bearer" for OpenRouter and for a subscription token
// (checked against a local fake API for all three).

import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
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
  const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  if (provider === 'openrouter' && env.ANTHROPIC_AUTH_TOKEN) {
    return { envName: 'ANTHROPIC_AUTH_TOKEN', header: 'authorization', secret: env.ANTHROPIC_AUTH_TOKEN, base, tokenPrefix: '' };
  }
  if (provider === 'api' && env.ANTHROPIC_API_KEY) {
    return { envName: 'ANTHROPIC_API_KEY', header: 'x-api-key', secret: env.ANTHROPIC_API_KEY, base, tokenPrefix: '' };
  }
  if (provider === 'subscription' && env.CLAUDE_CODE_OAUTH_TOKEN) {
    return { envName: 'CLAUDE_CODE_OAUTH_TOKEN', header: 'authorization', secret: env.CLAUDE_CODE_OAUTH_TOKEN, base, tokenPrefix: 'sk-ant-oat01-' };
  }
  return null;
}

/** Every variable that may hold a model credential: never handed to Claude Code as is. */
export const CREDENTIAL_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;

const DROP = new Set(['host', 'connection', 'authorization', 'x-api-key']);
const tokens = new Set<string>();
let server: Server | null = null;
let listening: Promise<number> | null = null;
let upstream: Upstream | null = null;

function handle(req: IncomingMessage, res: ServerResponse): void {
  const up = upstream!;
  const sent = String(req.headers[up.header] ?? '').replace(/^Bearer\s+/i, '');
  // Claude Code's connectivity check carries no credential.
  const hello = req.method === 'HEAD' && req.url === '/api/hello';
  if (!hello && !tokens.has(sent)) {
    res.writeHead(401, { 'content-type': 'application/json' })
      .end('{"type":"error","error":{"type":"authentication_error","message":"invalid relay token"}}');
    return;
  }
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !DROP.has(k)));
  if (!hello) headers[up.header] = up.header === 'authorization' ? `Bearer ${up.secret}` : up.secret;
  // Host and port come from the provider's address, never from the request:
  // whatever the request names stays a path on the provider's server.
  const base = new URL(up.base);
  const out = (base.protocol === 'https:' ? httpsRequest : httpRequest)({
    host: base.hostname, port: base.port || undefined, method: req.method, headers,
    path: base.pathname.replace(/\/+$/, '') + (req.url!.startsWith('/') ? '' : '/') + req.url,
  }, answer => {
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    // A provider answer cut off midway must end Claude Code's request too,
    // or it waits for the rest of the stream until the run's deadline.
    answer.on('aborted', () => res.destroy());
    answer.on('error', () => res.destroy());
    answer.pipe(res);
  });
  out.on('error', err => {
    log.warn({ context: 'keyrelay', err: err.message }, 'Relay request failed');
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(502, { 'content-type': 'application/json' })
      .end('{"type":"error","error":{"type":"api_error","message":"relay could not reach the provider"}}');
  });
  res.on('close', () => out.destroy());
  req.pipe(out);
}

function start(): Promise<number> {
  server = createServer(handle);
  return new Promise((ok, fail) => {
    server!.once('error', fail);
    server!.listen(0, '127.0.0.1', () => ok((server!.address() as { port: number }).port));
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
  // A failed start is not kept: the next run tries again.
  listening ??= start().catch(err => { listening = null; server = null; throw err; });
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
