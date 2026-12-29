// Hosted MCP servers (Notion, Linear, Atlassian, …) that sign in with OAuth, or
// take a key the owner stored (connectWithKey).
//
// After sign-in the provider sends the browser to a loopback address. Nothing
// listens there on the owner's phone, so the page fails to load; the owner
// pastes or shares that address back in Telegram (ask_secret "oauth_reply"),
// and we finish the sign-in with its code. PKCE ties the code to a verifier
// kept in memory with the pending sign-in, and the state must match the
// sign-in we started. Client registration and tokens are kept in the vault; the
// orchestrator relays the server (mcpproxy.ts), so the agent never holds them.

import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { safeFetch } from './security.js';
import { getSecret } from './secrets.js';
import { vaultDelete, vaultGet, vaultSet } from './vault.js';

const REDIRECT_URL = 'http://127.0.0.1:53683/callback';
const SIGN_IN_MS = 15 * 60_000;

/** Every request to a hosted server goes through the SSRF guard. Long-lived streams carry their own signal. */
const mcpFetch: FetchLike = (url, init) =>
  safeFetch(String(url), init ?? {}, 5, init?.signal ? 0 : 30_000);

export type Transport = 'streamable-http' | 'sse';

export function remoteTransport(url: string, kind: Transport, opts: { headers?: Record<string, string>; authProvider?: OAuthClientProvider; fetch?: FetchLike } = {}) {
  const common = { fetch: opts.fetch ?? mcpFetch, authProvider: opts.authProvider, requestInit: opts.headers ? { headers: opts.headers } : undefined };
  return kind === 'sse'
    ? new SSEClientTransport(new URL(url), common)
    : new StreamableHTTPClientTransport(new URL(url), common);
}

/** A stored key a hosted server gets with every request; .mcp.json holds only its name. */
export interface KeyRef { secret: string; header?: string }
const KEY_HEADER_RE = /^(?=[\w-]*(?:key|token|auth))[A-Za-z][A-Za-z0-9-]{1,60}$/i;

/** Only keys stored for integrations, only in a header made for keys. */
export function isKeyRef(k: unknown): k is KeyRef {
  const r = k as Partial<KeyRef> | null;
  return !!r && typeof r === 'object' && typeof r.secret === 'string' && /^mcp_[a-z0-9_]{1,36}$/.test(r.secret) &&
    (r.header === undefined || (typeof r.header === 'string' && KEY_HEADER_RE.test(r.header)));
}

export function keyHeaders(k: KeyRef): Record<string, string> | null {
  const value = getSecret(k.secret);
  if (!value) return null;
  return k.header && !/^authorization$/i.test(k.header) ? { [k.header]: value } : { Authorization: `Bearer ${value}` };
}

/** Try a server with the owner's key: how many tools it offers. `fetch` only for tests. */
export async function connectWithKey(url: string, kind: Transport, key: KeyRef, fetch?: FetchLike): Promise<number> {
  const headers = keyHeaders(key);
  if (!headers) throw new Error(`no stored key "${key.secret}": ask_secret it first`);
  return countTools(remoteTransport(url, kind, { headers, fetch }));
}

async function countTools(transport: ReturnType<typeof remoteTransport>): Promise<number> {
  const client = new Client({ name: 'cakeagent', version: '1.0.0' });
  await client.connect(transport);
  try { return (await client.listTools()).tools.length; } finally { await client.close().catch(() => {}); }
}

interface Saved { client?: OAuthClientInformationMixed; tokens?: OAuthTokens }

const key = (server: string) => `oauth.${server.toLowerCase()}`;

function load(server: string): Saved {
  try { return JSON.parse(vaultGet(key(server))?.value ?? '{}') as Saved; } catch { return {}; }
}
function save(server: string, patch: Partial<Saved>): void {
  vaultSet(key(server), 'secret', JSON.stringify({ ...load(server), ...patch }));
}

export function hasSignIn(server: string): boolean { return !!load(server).tokens; }
export function forgetSignIn(server: string): void { try { vaultDelete(key(server)); } catch { /* vault unavailable */ } }

/** OAuth client state for one server, kept in the vault. Exported for tests. */
export class VaultAuth implements OAuthClientProvider {
  authUrl?: URL;
  lastState?: string;
  constructor(private readonly server: string) {}
  get redirectUrl() { return REDIRECT_URL; }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'CakeAgent',
      redirect_uris: [REDIRECT_URL],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  state() { this.lastState = randomBytes(16).toString('base64url'); return this.lastState; }
  clientInformation() { return load(this.server).client; }
  saveClientInformation(client: OAuthClientInformationMixed) { save(this.server, { client }); }
  tokens() { return load(this.server).tokens; }
  saveTokens(tokens: OAuthTokens) { save(this.server, { tokens }); }
  // Only remembered: startSignIn hands it to the owner. In a normal tool call
  // it means the sign-in expired, and the call fails with UnauthorizedError.
  redirectToAuthorization(url: URL) { this.authUrl = url; }
  // The PKCE verifier stays with this sign-in (the pending entry holds this
  // object): a relay call to the same server meanwhile cannot replace it.
  private verifier?: string;
  saveCodeVerifier(verifier: string) { this.verifier = verifier; }
  codeVerifier() {
    if (!this.verifier) throw new Error('No sign-in in progress');
    return this.verifier;
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all') forgetSignIn(this.server);
    else if (scope === 'client') save(this.server, { client: undefined, tokens: undefined });
    else if (scope === 'tokens') save(this.server, { tokens: undefined });
    else if (scope === 'verifier') this.verifier = undefined;
  }
}

interface Pending { state: string; transport: StreamableHTTPClientTransport | SSEClientTransport; url: string; kind: Transport; expires: number; fetch?: FetchLike }
const pending = new Map<string, Pending>();

type StartResult = { connected: number } | { link: string; host: string };

/** Connect, or return the provider's sign-in link when the server asks for one. `fetch` only for tests. */
export async function startSignIn(server: string, url: string, kind: Transport, fetch?: FetchLike): Promise<StartResult> {
  const auth = new VaultAuth(server);
  const transport = remoteTransport(url, kind, { authProvider: auth, fetch });
  try {
    return { connected: await countTools(transport) };
  } catch (err) {
    if (!(err instanceof UnauthorizedError) || !auth.authUrl || !auth.lastState) throw err;
    if (auth.authUrl.protocol !== 'https:') throw new Error('the server offered a sign-in page without https');
    pending.set(server, { state: auth.lastState, transport, url, kind, expires: Date.now() + SIGN_IN_MS, fetch });
    return { link: auth.authUrl.href, host: auth.authUrl.hostname };
  }
}

/** Drop a sign-in that was started but not finished. */
export function cancelSignIn(server: string): void { pending.delete(server); forgetSignIn(server); }

/**
 * The address the owner pasted or shared (a shared page also carries its
 * title). It must be our loopback callback with the state of this sign-in.
 */
export function callbackParams(text: string, expectedState: string): { code: string } | { error: string } | null {
  const m = /http:\/\/(?:127\.0\.0\.1|localhost):53683\/callback\?\S+/.exec(text);
  if (!m) return null;
  let u: URL;
  try { u = new URL(m[0]); } catch { return null; }
  if (u.searchParams.get('state') !== expectedState) return null;
  const error = u.searchParams.get('error');
  if (error) return { error: `${error}: ${u.searchParams.get('error_description') ?? ''}`.replace(/[^\w .,:;'()-]/g, '').slice(0, 200) };
  const code = u.searchParams.get('code');
  return code && code.length < 4000 ? { code } : null;
}

export async function finishSignIn(server: string, pasted: string): Promise<{ connected: number; url: string; kind: Transport }> {
  const p = pending.get(server);
  if (!p || p.expires < Date.now()) { pending.delete(server); throw new Error('no sign-in is waiting (they last 15 minutes): start again'); }
  const r = callbackParams(pasted, p.state);
  if (!r) throw new Error('that is not the address of the page from this sign-in (it starts with http://127.0.0.1:53683/callback?)');
  if ('error' in r) { pending.delete(server); throw new Error(`the provider refused: ${r.error}`); }
  await p.transport.finishAuth(r.code);
  pending.delete(server);
  return { connected: await countTools(remoteTransport(p.url, p.kind, { authProvider: new VaultAuth(server), fetch: p.fetch })), url: p.url, kind: p.kind };
}
