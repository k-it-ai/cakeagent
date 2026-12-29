// External MCP servers relayed by the orchestrator (hosted ones always, local ones under the privilege split).
//
// Without the split, Claude Code starts the servers in .mcp.json itself. With
// it, Claude Code runs as the agent user, so a hijacked shell could read the
// servers' tokens (their environment, their token files). Instead the
// orchestrator starts each server as a third user (CAKEAGENT_MCP_USER, made by
// `setup.sh privsep`) and relays its tools to the agent through an in-process
// MCP server of the same name, so tool names and approvals stay the same.
//
// - The agent user never sees a token: not in its environment, not in a file.
// - The server process never sees the orchestrator's secrets: it runs as its
//   own user, with only the variables listed for it in .mcp.json.
// - Remote servers (http/sse) are always relayed from the orchestrator, with
//   or without the split: no third-party code runs for them, their requests
//   pass the SSRF guard, and their keys and sign-ins (mcpauth.ts) stay here.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { log } from './logger.js';
import { isKeyRef, keyHeaders, remoteTransport, VaultAuth, type KeyRef } from './mcpauth.js';

export function mcpUser(env = process.env): string | null {
  const u = env.CAKEAGENT_MCP_USER?.trim();
  return u && /^[a-z_][a-z0-9_-]{0,31}$/.test(u) ? u : null;
}

interface StdioConf { command: string; args?: string[]; env?: Record<string, string> }
interface RemoteConf { type: 'http' | 'sse'; url: string; headers?: Record<string, string>; oauth?: boolean; key?: KeyRef }
type Conf = StdioConf | RemoteConf;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseConf(raw: unknown): Conf | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const strings = (o: unknown) => o === undefined ||
    (!!o && typeof o === 'object' && !Array.isArray(o) && Object.values(o).every(v => typeof v === 'string'));
  if ((r.type === 'http' || r.type === 'sse') && typeof r.url === 'string' && /^https:\/\//.test(r.url) && strings(r.headers) &&
      (r.oauth === undefined || typeof r.oauth === 'boolean') && (r.key === undefined || isKeyRef(r.key))) {
    return { type: r.type, url: r.url, ...(r.headers ? { headers: r.headers as Record<string, string> } : {}), ...(r.oauth ? { oauth: true } : {}), ...(r.key ? { key: r.key as KeyRef } : {}) };
  }
  if ((r.type === undefined || r.type === 'stdio') && typeof r.command === 'string' && r.command &&
      (r.args === undefined || (Array.isArray(r.args) && r.args.every(a => typeof a === 'string'))) && strings(r.env)) {
    const env = r.env as Record<string, string> | undefined;
    if (env && Object.keys(env).some(k => !ENV_NAME.test(k))) return null;
    return { command: r.command, args: r.args as string[] | undefined, env };
  }
  return null;
}

/** sudo argv for one server: names of its variables only, never values. Exported for tests. */
export function mcpSudoArgs(user: string, conf: StdioConf, path: string): string[] {
  const keep = Object.keys(conf.env ?? {}).filter(k => ENV_NAME.test(k));
  return [
    '-n', '-H', '-u', user,
    ...(keep.length ? [`--preserve-env=${keep.join(',')}`] : []),
    // sudo's secure_path drops PATH; env(1) puts the orchestrator's back so
    // `npx`/`uvx` resolve as they would without the split.
    '--', '/usr/bin/env', `PATH=${path}`, conf.command, ...(conf.args ?? []),
  ];
}

function transportFor(name: string, conf: Conf, user: string): Transport {
  if ('url' in conf) {
    return remoteTransport(conf.url, conf.type === 'sse' ? 'sse' : 'streamable-http',
      { headers: conf.headers, authProvider: conf.oauth ? new VaultAuth(name) : undefined });
  }
  const path = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  return new StdioClientTransport({
    command: 'sudo',
    args: mcpSudoArgs(user, conf, path),
    // Only what the server was configured with; sudo drops the rest anyway.
    env: { PATH: path, ...(conf.env ?? {}) },
    // Its own output can contain its tokens: keep it out of the journal.
    stderr: 'ignore',
    cwd: '/',
  });
}

const CONNECT_MS = 120_000;
const CALL_MS = 10 * 60_000;

interface Entry { key: string; client: Promise<Client> }
const pool = new Map<string, Entry>();

function connect(name: string, conf: Conf, user: string, key: string): Promise<Client> {
  const client = new Client({ name: 'cakeagent', version: '1.0.0' });
  const done = (async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.connect(transportFor(name, conf, user)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('did not start in time')), CONNECT_MS); }),
      ]);
    } catch (err) {
      client.close().catch(() => {});
      throw err;
    } finally {
      clearTimeout(timer);
    }
    return client;
  })();
  client.onclose = () => {
    // Started again on the next call.
    if (pool.get(name)?.key === key) pool.delete(name);
  };
  done.catch(err => {
    if (pool.get(name)?.key === key) pool.delete(name);
    log.warn({ context: 'mcp', server: name, err: (err as Error).message }, 'External MCP server failed to start');
  });
  return done;
}

function clientFor(name: string, conf: Conf, user: string, key: string): Promise<Client> {
  const cur = pool.get(name);
  if (cur && cur.key === key) return cur.client;
  if (cur) cur.client.then(c => c.close()).catch(() => {});
  const entry = { key, client: connect(name, conf, user, key) };
  pool.set(name, entry);
  return entry.client;
}

/** A fresh in-process server per run that forwards to the long-lived client. */
function relay(name: string, get: () => Promise<Client>): McpServer {
  const server = new McpServer({ name, version: '1.0.0' }, { capabilities: { tools: {} } });
  // The run's abort (/stop, deadline) reaches the server as a cancellation.
  server.server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
    const client = await get();
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await client.listTools(cursor ? { cursor } : undefined, { signal: extra.signal });
      tools.push(...r.tools);
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    return { tools };
  });
  server.server.setRequestHandler(CallToolRequestSchema, async (req, extra) =>
    (await get()).callTool(req.params, undefined, { timeout: CALL_MS, signal: extra.signal }));
  return server;
}

/**
 * Turn the .mcp.json servers into relayed in-process servers: remote ones
 * always, local ones when `user` (the privilege split's MCP user) is given;
 * otherwise Claude Code starts local ones itself. Servers that were removed
 * or changed are stopped. Entries that cannot be parsed are dropped (and
 * logged), never handed to the agent.
 */
export function relayServers(configs: Record<string, unknown>, user: string | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const wanted = new Map<string, { conf: Conf; key: string }>();
  for (const [name, raw] of Object.entries(configs)) {
    const conf = parseConf(raw);
    if (!conf) {
      log.warn({ context: 'mcp', server: name }, 'Unsupported MCP server entry in .mcp.json — skipped');
      continue;
    }
    if (!('url' in conf) && !user) { out[name] = raw; continue; }
    // Read here, so that a new key opens a new connection.
    if ('url' in conf && conf.key) conf.headers = { ...conf.headers, ...keyHeaders(conf.key) };
    wanted.set(name, { conf, key: JSON.stringify(conf) });
  }
  for (const [name, e] of pool) {
    if (wanted.get(name)?.key !== e.key) {
      pool.delete(name);
      e.client.then(c => c.close()).catch(() => {});
    }
  }
  for (const [name, { conf, key }] of wanted) {
    out[name] = { type: 'sdk', name, instance: relay(name, () => clientFor(name, conf, user ?? '', key)) };
  }
  return out;
}

/**
 * Stop every relayed server (shutdown). Some servers never finish closing
 * (seen with npx-started ones), so a stop or restart waits at most `ms`.
 */
export async function closeRelays(ms = 5000): Promise<void> {
  const all = [...pool.values()];
  pool.clear();
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled(all.map(e => e.client.then(c => c.close()))),
    new Promise<void>(resolve => { timer = setTimeout(resolve, ms); }),
  ]);
  clearTimeout(timer);
}
