// Connecting a cloud drive from the chat with rclone's non-interactive config.
//
// OAuth providers (Google Drive, Dropbox, OneDrive): rclone's local login
// helper runs on the server (127.0.0.1:53682). We give the owner the provider's
// real consent link; after "Allow", their browser tries to open
// http://127.0.0.1:53682/?state=…&code=… and shows an error page. The owner
// copies that address and sends it through ask_secret; we replay only the
// query to rclone's helper ourselves. Password providers (iCloud, WebDAV) take
// the password from ask_secret and show an approval card naming the server.

import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { configValue, getSecret, setConfig } from '../secrets.js';
import { vaultDelete } from '../vault.js';
import { requestApproval } from '../approvals.js';
import { getKv, logAudit, setKv, writeAtomic } from '../store.js';
import { rcloneConfPath, rcloneEnv } from './drive.js';
import { validCaldavUrl } from './setup.js';
import type { RunState } from '../types.js';
import { toolText as text } from '../types.js';

export const REMOTE = 'cloud';
/** A new sign-in is built and tested under this name; the old one stays until it works. */
export const NEW_REMOTE = 'cloud_new';
const AUTH_PORT = 53682;
const OAUTH_PROVIDERS = ['drive', 'dropbox', 'onedrive'] as const;
const PROVIDERS = [...OAUTH_PROVIDERS, 'iclouddrive', 'webdav'] as const;
type Provider = typeof PROVIDERS[number];
const LABEL: Record<Provider, string> = {
  drive: 'Google Drive', dropbox: 'Dropbox', onedrive: 'OneDrive', iclouddrive: 'iCloud', webdav: 'WebDAV / Nextcloud',
};

export interface RcloneQuestion { State: string; Option: null | { Name: string; Help?: string; DefaultStr?: string; Required?: boolean; IsPassword?: boolean; Examples?: Array<{ Value: string; Help: string }> }; Error: string }

/** The JSON question rclone prints in --non-interactive mode (last object in stdout). */
export function parseQuestion(stdout: string): RcloneQuestion | null {
  const i = stdout.indexOf('{');
  if (i < 0) return null;
  try { return JSON.parse(stdout.slice(i)) as RcloneQuestion; } catch { return null; }
}

/** Questions answered with rclone's default (e.g. OneDrive "personal", first drive). */
export function canAutoAnswer(q: RcloneQuestion): boolean {
  const o = q.Option;
  return !!o && !o.IsPassword && o.DefaultStr !== undefined && o.DefaultStr !== '' && !/2fa|code|password/i.test(o.Name);
}

/**
 * The address the owner pasted after consenting. Only the query is kept and
 * it must carry the state of the login we started: a pasted link can never
 * make us request anything but rclone's own helper on loopback.
 */
export function callbackQuery(pasted: string, expectedState: string): string | null {
  let u: URL;
  try { u = new URL(pasted.trim()); } catch { return null; }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(u.hostname) || u.port !== String(AUTH_PORT)) return null;
  if (u.searchParams.get('state') !== expectedState || !u.searchParams.get('code')) return null;
  const q = new URLSearchParams();
  for (const [k, v] of u.searchParams) if (/^[a-z_]{1,40}$/.test(k) && v.length < 4000) q.append(k, v);
  return q.toString();
}

export function versionAtLeast(version: string, min: [number, number]): boolean {
  const m = /v?(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const [maj, minor] = [Number(m[1]), Number(m[2])];
  return maj > min[0] || (maj === min[0] && minor >= min[1]);
}

/** The useful part of rclone's stderr: its error lines, without timestamps or usage text. */
export function rcloneError(stderr: string): string {
  const lines = stderr.split('\n').map(l => l.replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d /, '').trim()).filter(Boolean);
  const errs = lines.filter(l => /error|failed/i.test(l) && !/^Use "rclone/.test(l));
  return [...new Set(errs.map(l => l.replace(/^(NOTICE|ERROR) ?: /, '')))].slice(-2).join(' ').slice(0, 400);
}

function run(dataDir: string, args: string[], input?: string, timeoutMs = 60_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile('rclone', args, { env: rcloneEnv(dataDir), timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout.includes('{')) reject(new Error(rcloneError(stderr) || err.message.slice(-300)));
      else resolve({ stdout, stderr });
    });
    if (input !== undefined) { child.stdin?.end(input); }
  });
}

/**
 * A remote section for rclone.conf. The (obscured) password goes into the
 * owner-only config file directly, never into a command line, where other
 * processes could read it.
 */
export function remoteSection(name: string, fields: Array<[string, string]>): string {
  for (const [k, v] of fields) {
    if (!/^[a-z_]{1,40}$/.test(k) || /[\r\n]/.test(v)) throw new Error('Invalid setting');
  }
  return `[${name}]\n${fields.map(([k, v]) => `${k} = ${v}`).join('\n')}\n`;
}

/** rclone.conf without `to`'s old section and with `from`'s section named `to`; null if `from` is missing. */
export function swapSections(conf: string, from: string, to: string): string | null {
  const sections = conf.split(/^(?=\[[^\]\n]+\][ \t]*$)/m);
  const is = (s: string, name: string) => s.startsWith(`[${name}]`);
  if (!sections.some(s => is(s, from))) return null;
  return sections.filter(s => !is(s, to))
    .map(s => is(s, from) ? `[${to}]${s.slice(from.length + 2)}` : s).join('');
}

/** Put the tested new connection in place of the old one, in one atomic write. */
function promote(dataDir: string): void {
  const file = rcloneConfPath(dataDir);
  const next = swapSections(readFileSync(file, 'utf-8'), NEW_REMOTE, REMOTE);
  if (next === null) throw new Error('the new connection is missing in rclone.conf');
  writeAtomic(file, next);
}

/** Append a section (the remote was deleted before), written atomically, mode 600. */
function writeRemote(dataDir: string, section: string): void {
  const file = rcloneConfPath(dataDir);
  let current = '';
  try { current = readFileSync(file, 'utf-8'); } catch { /* new file */ }
  writeAtomic(file, (current.trimEnd() ? current.trimEnd() + '\n\n' : '') + section);
}

function loopbackGet(path: string): Promise<{ status: number; location: string | null }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: AUTH_PORT, path, method: 'GET', timeout: 15_000 }, res => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, location: (res.headers.location as string | undefined) ?? null });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

interface PendingLogin { provider: Provider; child: ChildProcess; state: string; output: Promise<{ stdout: string; stderr: string }>; timer: NodeJS.Timeout }
let pending: PendingLogin | null = null;
let lastQuestion: { state: string; name: string } | null = null;
/** What the current setup is connecting (kept across start → answer/finish). */
let starting: { provider: Provider; service: 'drive' | 'photos' } | null = null;

const CONNECTED_KEY = 'drive:connected_at';
const REMINDED_KEY = 'drive:reminded_at';
/** Apple's trust token for rclone lasts 30 days (rclone.org/iclouddrive). */
export const ICLOUD_DAYS = 30;

/**
 * iCloud needs a fresh sign-in every 30 days. From day 27 on, one reminder a
 * day until the owner reconnects. Returns the text to send, or null.
 */
export function driveReminder(now = Date.now()): string | null {
  if (configValue('RCLONE_PROVIDER') !== 'iclouddrive' || !configValue('RCLONE_REMOTE')) return null;
  const at = Number(getKv(CONNECTED_KEY) || 0);
  if (!at) return null;
  const left = Math.ceil(ICLOUD_DAYS - (now - at) / 86400_000);
  if (left > 3) return null;
  const hour = new Date(now).getHours();
  if (hour < 9 || hour >= 20) return null;
  if (now - Number(getKv(REMINDED_KEY) || 0) < 23 * 3600_000) return null;
  setKv(REMINDED_KEY, String(now));
  return left > 0
    ? `☁️ iCloud asks me to sign in again every ${ICLOUD_DAYS} days; mine runs out in ${left} day${left === 1 ? '' : 's'}. Say "reconnect iCloud" when you have your iPhone at hand (Apple sends a code).`
    : '☁️ My iCloud sign-in has run out, so files and backups to iCloud are paused. Say "reconnect iCloud" when you have your iPhone at hand (Apple sends a code).';
}

function cancelPending(): void {
  if (!pending) return;
  clearTimeout(pending.timer);
  pending.child.kill();
  pending = null;
}

async function startOauth(dataDir: string, provider: Provider): Promise<string> {
  cancelPending();
  const child = spawn('rclone', ['config', 'create', NEW_REMOTE, provider, 'config_is_local=true', '--non-interactive'], { env: rcloneEnv(dataDir) });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  const output = new Promise<{ stdout: string; stderr: string }>(resolve => child.on('close', () => resolve({ stdout, stderr })));
  const state = await new Promise<string>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('rclone did not start its login helper')), 20_000);
    child.stderr.on('data', d => {
      stderr += d;
      const m = /127\.0\.0\.1:53682\/auth\?state=([A-Za-z0-9_-]+)/.exec(stderr);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    child.on('close', () => { clearTimeout(t); reject(new Error(stderr.replace(/\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d /g, '').trim().slice(-300) || 'rclone exited')); });
  });
  pending = { provider, child, state, output, timer: setTimeout(cancelPending, 15 * 60_000) };
  const r = await loopbackGet(`/auth?state=${state}`);
  if (!r.location || !r.location.startsWith('https://')) throw new Error('rclone did not return a sign-in link');
  return r.location;
}

/** Answer rclone's follow-up questions with defaults where safe; stop at one that needs the owner. */
async function settle(dataDir: string, q: RcloneQuestion | null): Promise<RcloneQuestion | null> {
  for (let i = 0; i < 10 && q && q.Option && canAutoAnswer(q); i++) {
    const r = await run(dataDir, ['config', 'update', NEW_REMOTE, '--continue', '--state', q.State, '--result', q.Option.DefaultStr!, '--non-interactive']);
    q = parseQuestion(r.stdout);
  }
  return q;
}

async function finishIfDone(dataDir: string, q: RcloneQuestion | null, provider: string, stderr = ''): Promise<string> {
  if (!q) return `rclone did not finish: ${rcloneError(stderr) || 'no answer'}. Start again.`;
  if (q.Error) return `rclone: ${q.Error.slice(0, 300)}`;
  if (q.Option) {
    lastQuestion = { state: q.State, name: q.Option.Name };
    const examples = q.Option.Examples?.slice(0, 8).map(e => `${e.Value} (${e.Help.split('\n')[0]})`).join('; ');
    return `rclone asks "${q.Option.Name}": ${(q.Option.Help ?? '').split('\n').slice(0, 4).join(' ')}${examples ? ` Options: ${examples}` : ''}\n` +
      'Ask the owner, then connect_drive action "answer" with value (a code they read out is fine in chat; never a password).';
  }
  lastQuestion = null;
  try {
    await run(dataDir, ['lsjson', '--max-depth', '1', '--', `${NEW_REMOTE}:`], undefined, 120_000);
  } catch (err) {
    return `Signed in, but listing the drive failed: ${(err as Error).message}.${configValue('RCLONE_REMOTE') ? ' The earlier connection stays in use.' : ''}`;
  }
  promote(dataDir);
  const readOnly = starting?.provider === 'iclouddrive' && starting.service === 'photos';
  setConfig('RCLONE_REMOTE', REMOTE);
  setConfig('RCLONE_PROVIDER', starting?.provider ?? provider);
  setConfig('RCLONE_READONLY', readOnly ? '1' : '');
  setKv(CONNECTED_KEY, String(Date.now()));
  setKv(REMINDED_KEY, '');
  for (const n of ['secret.oauth_reply', 'secret.drive_password']) { try { vaultDelete(n); } catch { /* ignore */ } }
  logAudit('connect_drive', starting ? `${starting.provider}${readOnly ? ' (photos)' : ''}` : provider);
  const icloud = starting?.provider === 'iclouddrive';
  starting = null;
  if (readOnly) return 'iCloud Photos connected and tested. It is read-only: I can list and download photos, but receipts and backups need a writable drive (iCloud Drive, Google Drive, …), and only one drive can be connected at a time.';
  return 'Cloud drive connected and tested. Receipts are copied to it, and backups can use it (offer setup_backup if not set up).' +
    (icloud ? ` Tell the owner: Apple makes me sign in again every ${ICLOUD_DAYS} days; I will remind them a few days before.` : '');
}

export function driveSetupTools(state: RunState, dataDir: string): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    tool(
      'connect_drive',
      'Connect the owner\'s cloud drive (one at a time). action "start" with provider: drive (Google), dropbox, onedrive → returns a sign-in link for the owner; ' +
      'after they allow access their browser shows an error page — they copy that page\'s address; collect it with ask_secret name "oauth_reply", then action "finish". ' +
      'iclouddrive (service "drive" or "photos" — Photos is read-only, so no receipts/backups; needs apple_id and ask_secret "drive_password" with the REGULAR Apple ID password, ' +
      'app-specific passwords do not work; first the owner turns on iPhone Settings → Apple Account → iCloud → "Access iCloud Data on the Web"; ' +
      'Apple then sends a code (or they reply "sms") → action "answer"; with Advanced Data Protection they may also have to approve on a trusted device; the sign-in lasts 30 days). ' +
      'webdav (url, user, vendor nextcloud/owncloud/other; ask_secret "drive_password"). If rclone is missing or too old, run server_job "cloudtools" first.',
      {
        action: z.enum(['start', 'finish', 'answer', 'cancel']),
        provider: z.enum(PROVIDERS).optional(),
        apple_id: z.string().regex(/^[^\s@]+@[^\s@]+$/).max(200).optional(),
        service: z.enum(['drive', 'photos']).optional(),
        url: z.string().max(500).optional(),
        user: z.string().regex(/^[^\s\x00-\x1f]+$/).max(200).optional(),
        vendor: z.enum(['nextcloud', 'owncloud', 'other']).optional(),
        value: z.string().regex(/^[^\x00-\x1f]*$/).max(200).optional().describe('Answer to rclone\'s question (action "answer")'),
      },
      async (a) => {
        mkdirSync(join(dataDir, 'rclone'), { recursive: true, mode: 0o700 });
        // Leftovers of an unfinished sign-in. The connection in use is untouched.
        const dropNew = () => run(dataDir, ['config', 'delete', NEW_REMOTE]).catch(() => {});
        try {
          switch (a.action) {
            case 'cancel':
              cancelPending(); lastQuestion = null; starting = null;
              await dropNew();
              return text(`Cancelled.${configValue('RCLONE_REMOTE') ? ' The earlier connection stays in use.' : ''}`);
            case 'start': {
              if (!a.provider) return text('Which provider?');
              const v = await run(dataDir, ['version']).then(r => r.stdout.split('\n')[0], () => '');
              if (!v) return text('rclone is not installed: run server_job "cloudtools" first (the owner confirms).');
              if (a.provider === 'iclouddrive' && !versionAtLeast(v, [1, 69])) return text(`iCloud needs rclone 1.69+ (installed: ${v}). Run server_job "cloudtools" first.`);
              starting = { provider: a.provider, service: a.service ?? 'drive' };
              lastQuestion = null;
              if ((OAUTH_PROVIDERS as readonly string[]).includes(a.provider)) {
                cancelPending();
                await dropNew();
                const link = await startOauth(dataDir, a.provider);
                return text(`Send the owner this sign-in link for ${LABEL[a.provider]}:\n${link}\n` +
                  'Tell them: open it, allow access; the browser then shows an error page ("cannot connect") — that is expected. ' +
                  'Copy that page\'s address. Then ask_secret name "oauth_reply" (label "the address of that error page") and call action "finish". The link works for 15 minutes.');
              }
              const pass = configValue('DRIVE_PASSWORD');
              if (!pass) return text('First ask_secret name "drive_password" (for iCloud: the regular Apple ID password — app-specific passwords do not work; for WebDAV: an app password if the server offers one).');
              const fields: Array<[string, string]> = [['type', a.provider]];
              let where = '';
              if (a.provider === 'iclouddrive') {
                if (!a.apple_id) return text('Need apple_id.');
                fields.push(['apple_id', a.apple_id], ['service', a.service ?? 'drive']);
                where = `Apple (${a.apple_id}, iCloud ${a.service === 'photos' ? 'Photos' : 'Drive'})`;
              } else {
                if (!a.url || !validCaldavUrl(a.url) || !a.user) return text('Need an https url of a public server and user.');
                fields.push(['url', a.url], ['vendor', a.vendor ?? 'other'], ['user', a.user]);
                where = new URL(a.url).hostname;
              }
              const ok = await requestApproval({
                title: `☁️ Connect ${LABEL[a.provider]}`,
                detail: `Your password is sent only to ${where}.`,
                reason: 'For receipts, files and backups.',
              }, state);
              if (ok !== 'approved') return text('Not approved. Nothing saved.');
              const obscured = (await run(dataDir, ['obscure', '-'], pass)).stdout.trim();
              fields.push([a.provider === 'iclouddrive' ? 'password' : 'pass', obscured]);
              await dropNew();
              writeRemote(dataDir, remoteSection(NEW_REMOTE, fields));
              // Re-saving one plain setting runs the provider's login (iCloud: sign in, then Apple's code).
              const touch = a.provider === 'iclouddrive' ? `service=${a.service ?? 'drive'}` : `vendor=${a.vendor ?? 'other'}`;
              const r = await run(dataDir, ['config', 'update', NEW_REMOTE, touch, '--non-interactive'], undefined, 120_000);
              return text(await finishIfDone(dataDir, await settle(dataDir, parseQuestion(r.stdout)), a.provider));
            }
            case 'finish': {
              if (!pending) return text('No sign-in is waiting. Start again.');
              const pasted = getSecret('oauth_reply');
              try { vaultDelete('secret.oauth_reply'); } catch { /* ignore */ }
              if (!pasted) return text('No address yet: ask_secret name "oauth_reply" first.');
              const query = callbackQuery(pasted, pending.state);
              if (!query) return text('That is not the address of the error page from this sign-in (it starts with http://127.0.0.1:53682/?state=…). Ask again.');
              const p = pending;
              await loopbackGet(`/?${query}`);
              const out = await Promise.race([p.output, new Promise<{ stdout: string; stderr: string }>(r => setTimeout(() => r({ stdout: '', stderr: 'timed out' }), 60_000))]);
              cancelPending(); // rclone has exited, or is stopped after the timeout
              return text(await finishIfDone(dataDir, await settle(dataDir, parseQuestion(out.stdout)), p.provider, out.stderr));
            }
            case 'answer': {
              if (!lastQuestion || a.value === undefined) return text('Nothing to answer.');
              const r = await run(dataDir, ['config', 'update', NEW_REMOTE, '--continue', '--state', lastQuestion.state, '--result', a.value, '--non-interactive'], undefined, 120_000);
              return text(await finishIfDone(dataDir, await settle(dataDir, parseQuestion(r.stdout)), 'answer'));
            }
          }
        } catch (err) {
          return text(`Could not connect: ${(err as Error).message.slice(0, 400)}`);
        }
      },
    ),
  ];
}
