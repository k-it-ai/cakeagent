// Everything the agent has done as root, each time after the owner's card:
//  - admin_command: one call of the root helper (packages, services, firewall,
//    config files, certificates). The orchestrator runs it, so with the
//    privilege split the agent's own shell has no sudo rights at all.
//  - server_job: admin jobs that need root and must outlive a restart of the
//    bot: a full update (code + installer + packages), setting up the browser,
//    turning on the privilege split. The bot can only start a job by name; what
//    it does is fixed in the root-owned helper (setup.sh job <name>), run by
//    cakeagent-job@.service. The result lands in
//    /run/cakeagent-jobs/<name>.json; the bot reports it in the chat, also
//    after it was restarted by the job itself.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { getKvJson, setKv, logAudit } from './store.js';
import { MAX_CARD_DETAIL, requestApproval } from './approvals.js';
import { log } from './logger.js';
import type { RunState } from './types.js';
import { toolText as text } from './types.js';
import { shownArg } from './security.js';

const JOBS = ['update', 'browser', 'privsep', 'cloudtools', 'voice'] as const;
type JobName = typeof JOBS[number];

const JOB_UNIT = '/etc/systemd/system/cakeagent-job@.service';
const HELPER = '/usr/local/lib/cakeagent/setup.sh';
const JOB_DIR = '/run/cakeagent-jobs';
const PENDING_KEY = 'job:pending';
const GIVE_UP_MS = 45 * 60_000;

/** requestedAt 0: it was running already, so whatever it reports counts. since: when we began to follow it. */
interface PendingJob { name: JobName; chatId: string; requestedAt: number; since?: number }
interface JobResult { state: 'running' | 'done'; rc?: number; started?: number; finished?: number }

export function jobsAvailable(): boolean { return existsSync(JOB_UNIT); }
export const NO_JOBS = `This server needs one update over SSH first: sudo bash ${HELPER} update`;

export function isJobName(s: string): s is JobName { return (JOBS as readonly string[]).includes(s); }

/** Parse a job's status file; results older than the request are ignored. */
export function parseJobResult(raw: string, requestedAt: number): JobResult | null {
  try {
    const j = JSON.parse(raw) as JobResult;
    if (j.state !== 'running' && j.state !== 'done') return null;
    if (typeof j.started === 'number' && j.started < requestedAt - 5) return null;
    if (j.state === 'done' && typeof j.started !== 'number' && (j.finished ?? 0) < requestedAt) return null;
    return j;
  } catch { return null; }
}

/** The last useful lines of a job's log, for the chat. */
export function summarizeLog(log: string, lines = 8): string {
  return log.split('\n')
    .map(l => l.replace(/\x1b\[[0-9;]*m/g, '').trimEnd())
    .filter(l => l.trim() && !/^\s*(npm (warn|notice)|added \d+ packages)/i.test(l))
    .slice(-lines).join('\n').slice(-1500);
}

/** Start a root job and report its result in the chat when it is done. */
export function startJob(name: JobName, chatId: string, send: (chatId: string, text: string) => Promise<void>): Promise<string> {
  // One job is followed at a time: a second request would replace the first
  // one's report (and its follow-up, such as turning voice on).
  const open = pendingJob();
  if (open) return Promise.reject(new Error(`The ${open.name} job is still running. Wait for its report, then try again.`));
  return new Promise((resolve, reject) => {
    execFile('sudo', ['-n', 'bash', HELPER, 'run-job', name], { timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) { reject(new Error((stderr || err.message).trim().slice(0, 300))); return; }
      // Already running (started before we followed it): its own start time counts.
      const since = Math.floor(Date.now() / 1000);
      const requestedAt = /already running/.test(stdout) ? 0 : since;
      setKv(PENDING_KEY, JSON.stringify({ name, chatId, requestedAt, since } satisfies PendingJob));
      logAudit('server_job', name);
      watchPendingJob(send);
      resolve(stdout.trim());
    });
  });
}

export function pendingJob(): PendingJob | null {
  const p = getKvJson<PendingJob>(PENDING_KEY);
  return p && isJobName(p.name) ? p : null;
}

const DONE_TEXT: Record<JobName, [ok: string, failed: string]> = {
  update: ['✅ Update finished — I am running the new version.', '❌ The update did not go through; the previous version is running.'],
  browser: ['✅ The browser is set up. I can now open websites for you.', '❌ Setting up the browser failed.'],
  privsep: ['✅ Privilege split is on. My shell now runs as a separate, more limited user.', '❌ Turning on the privilege split failed.'],
  cloudtools: ['✅ Cloud tools are installed. We can connect your cloud drive now.', '❌ Installing the cloud tools failed.'],
  voice: ['✅ Speech recognition is installed.', '❌ Setting up speech recognition failed.'],
};

// What the bot does itself once a job has finished (e.g. voice: the TTS
// install and the setting). Registered at startup, so it runs after a restart too.
const followUps = new Map<JobName, (ok: boolean, chatId: string) => Promise<void>>();
export function onJobDone(name: JobName, fn: (ok: boolean, chatId: string) => Promise<void>): void { followUps.set(name, fn); }

/**
 * Watch the pending job and report it once. Called by startJob and at
 * startup (the update and privsep jobs restart the bot while they run).
 */
export function watchPendingJob(send: (chatId: string, text: string) => Promise<void>, intervalMs = 5000, dir = JOB_DIR): () => void {
  let timer: NodeJS.Timeout | null = null;
  const tick = async () => {
    const p = pendingJob();
    if (!p) { stop(); return; }
    const statusPath = join(dir, `${p.name}.json`);
    const r = existsSync(statusPath) ? parseJobResult(readFileSync(statusPath, 'utf-8'), p.requestedAt) : null;
    if (r?.state === 'done') {
      setKv(PENDING_KEY, '');
      stop();
      let tail = '';
      try { tail = summarizeLog(readFileSync(join(dir, `${p.name}.log`), 'utf-8')); } catch { /* no log */ }
      const [ok, failed] = DONE_TEXT[p.name];
      const text = r.rc === 0 ? `${ok}${tail ? `\n\n${tail}` : ''}` : `${failed}\n\n${tail || '(no log)'}`;
      await send(p.chatId, text).catch(err => log.warn({ context: 'jobs', err: (err as Error).message }, 'Job report failed'));
      await followUps.get(p.name)?.(r.rc === 0, p.chatId).catch(err => log.warn({ context: 'jobs', err: (err as Error).message }, 'Job follow-up failed'));
      return;
    }
    if (Date.now() / 1000 - (p.since ?? p.requestedAt) > GIVE_UP_MS / 1000) {
      setKv(PENDING_KEY, '');
      stop();
      await send(p.chatId, `⌛ The ${p.name} job has not reported back. Check on the server: journalctl -u cakeagent-job@${p.name} -n 50`).catch(() => {});
    }
  };
  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
  timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  timer.unref();
  return stop;
}

// --- Admin commands ------------------------------------------------------------

/** Helper subcommands the agent may ask for. The helper checks their arguments. */
const ADMIN_COMMANDS = ['apt-get', 'apt', 'systemctl', 'nft', 'iptables', 'ip6tables', 'ufw', 'firewall-cmd', 'fail2ban-client',
  'netfilter-persistent', 'install-config', 'remove-config', 'certbot', 'harden-sshd'] as const;

// With the card's 10 minutes this stays below Claude Code's 15-minute tool limit.
const ADMIN_WAIT_MS = 4 * 60_000;

/** One helper call; resolves with what the agent should see, whatever happened. */
function runHelper(args: string[], input: string, waitMs = ADMIN_WAIT_MS): Promise<string> {
  return new Promise(done => {
    // The process belongs to root, so it can not be stopped from here: a slow
    // one (a big package) goes on after the wait.
    const timer = setTimeout(() => done('Still running after 4 minutes; it goes on in the background. Check the result later.'), waitMs);
    const child = execFile('sudo', ['-n', 'bash', HELPER, ...args], {
      maxBuffer: 32 * 1024 * 1024, env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' },
    }, (err, stdout, stderr) => {
      clearTimeout(timer);
      const out = `${stdout}${stderr}`.trim().slice(-6000);
      done(`${err ? `Failed${typeof err.code === 'number' ? ` (exit code ${err.code})` : ''}` : 'Done'}.${out ? `\n${out}` : err ? ` ${err.message.slice(0, 300)}` : ''}`);
    });
    child.stdin?.on('error', () => { /* refused before it read the content */ });
    child.stdin?.end(input);
  });
}

export function adminTools(state: RunState, run = runHelper): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    tool(
      'admin_command',
      'Run one admin command as root; the owner confirms it on a card. One argument per list entry, no shell syntax. Examples: ' +
      'apt-get ["install","-y","jq"]; systemctl ["restart","nginx"]; ufw ["allow","443/tcp"]; certbot ["certonly","--webroot",…]; ' +
      'harden-sshd []. install-config [target] with content writes a file under /etc (nginx, systemd units, sysctl.d, …), remove-config [target] deletes one.',
      {
        command: z.enum(ADMIN_COMMANDS),
        args: z.array(z.string().min(1).max(500)).max(60).default([]),
        content: z.string().min(1).max(100_000).optional().describe('install-config only: the whole file'),
      },
      async (a) => {
        // Nothing the card could not show: control and invisible characters.
        if (a.args.some(x => /[\p{C}\p{Zl}\p{Zp}]/u.test(x))) return text('Arguments must be plain text.');
        if ((a.command === 'install-config') !== (a.content !== undefined) || (a.content !== undefined && a.args.length !== 1)) {
          return text('install-config takes one target in args and the file in content; other commands take no content.');
        }
        const line = [a.command, ...a.args.map(shownArg)].join(' ');
        const detail = a.content === undefined ? line : `${line}\n\n${a.content}`;
        if (detail.length > MAX_CARD_DETAIL) {
          return text(`Too long to show the owner in full (${detail.length} of at most ${MAX_CARD_DETAIL} characters): split it, for example into several files.`);
        }
        const d = await requestApproval({ title: 'Run an admin command', detail, reason: 'Runs as root on the server.' }, state);
        if (d !== 'approved') {
          return text(d === 'timeout' ? 'The owner did not answer in time. Do not retry; tell them what you wanted to do.'
            : 'The owner rejected this. Do not retry it or work around it.');
        }
        logAudit('admin_command', line.slice(0, 500));
        return text(await run([a.command, ...a.args], a.content ?? ''));
      },
    ),
  ];
}

// --- Job tool ------------------------------------------------------------------

const JOB_CARD: Record<JobName, { title: string; detail: string }> = {
  update: { title: '⬆️ Update CakeAgent', detail: 'Installs the newest release (verified), runs the tests, restarts. Rolls back if anything fails.' },
  browser: { title: '🌐 Set up the browser', detail: 'Installs Podman and builds the isolated browser container (a few minutes, ~500 MB).' },
  privsep: { title: '🔒 Turn on the privilege split', detail: 'My shell runs as a second, limited user that cannot read my keys or database. I restart; conversations start fresh, memory is kept.' },
  cloudtools: { title: '☁️ Install cloud tools', detail: 'Installs rclone (official release, checksum-verified) and restic, for your cloud drive and backups.' },
  voice: { title: '🎙 Set up speech recognition', detail: 'Installs ffmpeg and downloads the speech model for English, German and Russian (70 MB, checksum-verified). Audio stays on your server.' },
};

export function jobTools(state: RunState, chatId: string, send: (chatId: string, text: string) => Promise<void>): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    tool(
      'server_job',
      'Run an admin job on the server that needs root, when the owner asks: "update" (newest release incl. installer), ' +
      '"browser" (set up the isolated browser), "privsep" (privilege split, more isolation), "cloudtools" (rclone + restic, needed before connect_drive/backup), ' +
      '"voice" (speech recognition for English, German and Russian; /settings → Voice In starts it by itself). ' +
      'The owner confirms with a button. ' +
      'The result is reported in the chat automatically, also after a restart.',
      { job: z.enum(JOBS) },
      async (a) => {
        if (!jobsAvailable()) return text(NO_JOBS);
        const open = pendingJob();
        if (open) return text(`The ${open.name} job is still running; its result comes in the chat. Start this one after that.`);
        const card = JOB_CARD[a.job];
        const ok = await requestApproval({ title: card.title, detail: card.detail, reason: 'Runs as root on the server.' }, state);
        if (ok !== 'approved') return text('Not approved. Nothing started.');
        try {
          await startJob(a.job, chatId, send);
        } catch (err) {
          return text(`Could not start it: ${(err as Error).message}`);
        }
        return text(`Started "${a.job}" (the owner already approved it). It runs on its own; the result will appear in the chat. Tell the owner briefly.`);
      },
    ),
  ];
}
