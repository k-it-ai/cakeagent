import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backupDue, backupExcludes } from '../src/backup.js';
import { sortVersionTags, resolveTarget, safeUpdate, savePendingUpdate, takePendingUpdate } from '../src/update.js';
import { agentUser, sudoArgs } from '../src/privsep.js';

// --- backup ---

test('backup: due once a night after 03:00, failures retried hourly', () => {
  const at = (h: number, m = 0) => new Date(2026, 5, 10, h, m);
  assert.equal(backupDue(at(2, 59), null), false);
  assert.equal(backupDue(at(3, 0), null), true);
  const okTonight = { at: at(3, 5).toISOString(), ok: true };
  assert.equal(backupDue(at(4), okTonight), false);
  const okYesterday = { at: new Date(2026, 5, 9, 3, 5).toISOString(), ok: true };
  assert.equal(backupDue(at(3, 10), okYesterday), true);
  const failed = { at: at(3, 5).toISOString(), ok: false };
  assert.equal(backupDue(at(3, 30), failed), false);
  assert.equal(backupDue(at(4, 10), failed), true);
});

test('backup: live database files and caches are excluded', () => {
  const ex = backupExcludes('/opt/cakeagent', '/opt/cakeagent/data');
  assert.ok(ex.includes('data/store.db'));
  assert.ok(ex.includes('data/store.db-wal'));
  assert.ok(ex.includes('data/tmp'));
  assert.ok(ex.includes('data/models'));
  assert.ok(!ex.includes('data/backup'), 'the consistent snapshot must be included');
});

// --- update ---

test('update: version tags sort newest first, junk ignored', () => {
  assert.deepEqual(sortVersionTags(['v1.2.0', 'v1.10.0', 'v1.9.3', 'latest', 'v2', 'v1.2.0-rc1']),
    ['v2', 'v1.10.0', 'v1.9.3', 'v1.2.0']);
});

function fakeGit(opts: { verified: string[] }) {
  const calls: string[][] = [];
  const git = async (args: string[]) => {
    calls.push(args);
    if (args.includes('verify-tag')) {
      const tag = args[args.length - 1];
      if (!opts.verified.includes(tag)) throw new Error('bad signature');
      return '';
    }
    if (args[0] === 'tag') return 'v1.0.0\nv1.1.0\nv1.2.0\n';
    if (args[0] === 'rev-parse' && args[1]?.endsWith('^{commit}')) return `sha-${args[1].replace('^{commit}', '')}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'origin/main\n';
    if (args[0] === 'rev-parse') return 'sha-main\n';
    return '';
  };
  return { git, calls };
}

test('update: with a pinned signer, the newest verified tag wins; unsigned newer tags are skipped', async () => {
  const { git, calls } = fakeGit({ verified: ['v1.1.0'] });
  const t = await resolveTarget(git, '/etc/cakeagent/allowed_signers');
  assert.deepEqual(t, { ref: 'sha-v1.1.0', label: 'v1.1.0' });
  const verify = calls.find(c => c.includes('verify-tag'))!;
  assert.ok(verify.includes('gpg.format=ssh'));
  assert.ok(verify.includes('gpg.ssh.program=ssh-keygen'), 'verifier pinned, not taken from repo config');
  assert.ok(verify.includes('gpg.ssh.allowedSignersFile=/etc/cakeagent/allowed_signers'));
});

test('update: with a pinned signer and no valid signature, nothing is installed', async () => {
  const { git } = fakeGit({ verified: [] });
  await assert.rejects(resolveTarget(git, '/x'), /trusted signature/);
});

test('update: without a signer, the tracked branch is followed', async () => {
  const { git } = fakeGit({ verified: [] });
  assert.deepEqual(await resolveTarget(git, null), { ref: 'sha-main', label: 'origin/main' });
});

test('update: failing tests roll back to the previous commit and rebuild', async () => {
  const calls: string[] = [];
  let head = 'old';
  const run = async (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.join(' ')}`);
    if (cmd === 'git') {
      if (args[0] === 'status') return '';
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return head;
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'origin/main';
      if (args[0] === 'rev-parse') return 'new';
      if (args[0] === 'merge') head = 'new';
      if (args[0] === 'reset') head = args[args.length - 1];
      return '';
    }
    if (cmd === 'npm' && args[0] === 'test') throw new Error('1 failing');
    return '';
  };
  const r = await safeUpdate(run, { signersFile: '/nonexistent', upstreamFile: '/nonexistent' });
  assert.equal(r.status, 'failed');
  assert.match(r.message, /rolled back/);
  assert.equal(head, 'old');
  const afterReset = calls.slice(calls.findIndex(c => c.startsWith('git reset')));
  assert.ok(afterReset.some(c => c === 'npm run build'), 'previous version is rebuilt');
});

test('update: local changes and non-fast-forward targets are refused', async () => {
  const dirty = await safeUpdate(async (cmd, args) => (cmd === 'git' && args[0] === 'status' ? ' M src/x.ts' : ''), { signersFile: '/nonexistent', upstreamFile: '/nonexistent' });
  assert.equal(dirty.status, 'refused');
  const nonFf = await safeUpdate(async (cmd, args) => {
    if (args[0] === 'status') return '';
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'old';
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'origin/main';
    if (args[0] === 'rev-parse') return 'rewritten';
    if (args[0] === 'merge-base') throw new Error('not ancestor');
    return '';
  }, { signersFile: '/nonexistent', upstreamFile: '/nonexistent' });
  assert.equal(nonFf.status, 'refused');
  assert.match(nonFf.message, /fast-forward/);
});

test('update: the pending report is read once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cake-upd-'));
  savePendingUpdate(dir, { chatId: '1', before: 'a', after: 'b', message: 'Updated to v1.' });
  assert.equal(takePendingUpdate(dir)?.message, 'Updated to v1.');
  assert.equal(takePendingUpdate(dir), null);
  writeFileSync(join(dir, 'update-pending.json'), '{broken');
  assert.equal(takePendingUpdate(dir), null);
  assert.equal(existsSync(join(dir, 'update-pending.json')), false);
});

// --- privilege split ---

test('privsep: only a plausible user name enables it', () => {
  assert.equal(agentUser({}), null);
  assert.equal(agentUser({ CAKEAGENT_AGENT_USER: 'cakeagent-agent' }), 'cakeagent-agent');
  assert.equal(agentUser({ CAKEAGENT_AGENT_USER: 'root; rm -rf /' }), null);
  assert.equal(agentUser({ CAKEAGENT_AGENT_USER: '-u' }), null);
});

test('privsep: sudo drops to the agent user without forwarding HOME or odd names', () => {
  const args = sudoArgs('cakeagent-agent', {
    command: '/opt/cakeagent/node_modules/x/claude', args: ['--print'],
    env: { ANTHROPIC_API_KEY: 'k', HOME: '/opt/cakeagent', XDG_RUNTIME_DIR: '/run/user/999', PATH: '/usr/bin', 'BAD-NAME': 'x', UNSET: undefined },
  });
  assert.deepEqual(args.slice(0, 3), ['-n', '-u', 'cakeagent-agent']);
  const keep = args[3].replace('--preserve-env=', '').split(',');
  assert.ok(keep.includes('ANTHROPIC_API_KEY'));
  assert.ok(!keep.includes('HOME'));
  assert.ok(!keep.includes('XDG_RUNTIME_DIR'));
  assert.ok(!keep.includes('BAD-NAME'));
  assert.ok(!keep.includes('UNSET'));
  assert.ok(!args.join(' ').includes('=k'), 'values never appear in argv (sudo logs argv)');
  assert.deepEqual(args.slice(4), ['--', '/opt/cakeagent/node_modules/x/claude', '--print']);
  assert.equal(sudoArgs('u', { command: 'node', args: [], env: {} })[4 + 1], process.execPath);
});

test('update: a release that changes the installer says to run setup.sh update once', async () => {
  const fake = (installerChanged: boolean) => async (cmd: string, args: string[]) => {
    if (cmd !== 'git') return '';
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'old';
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'origin/main';
    if (args[0] === 'rev-parse') return 'new';
    if (args[0] === 'diff' && installerChanged) throw new Error('differs');
    return '';
  };
  const changed = await safeUpdate(fake(true), { signersFile: '/nonexistent', upstreamFile: '/nonexistent' });
  assert.equal(changed.status, 'updated');
  assert.match(changed.message, /setup\.sh update/);
  const same = await safeUpdate(fake(false), { signersFile: '/nonexistent', upstreamFile: '/nonexistent' });
  assert.doesNotMatch(same.message, /setup\.sh/);
});

test('agent: every run starts with the date, time and time zone', async () => {
  const { nowLine } = await import('../src/agent.js');
  const line = nowLine(new Date(2026, 11, 14, 13, 5));
  assert.match(line, /^\[NOW\] Monday, 14 December 2026 at 13:05 — \S+ \(UTC[+-]\d\d:\d\d\)$/);
});

test('telegram lock: a live holder blocks, a stale lock is taken over', async () => {
  const { acquireTelegramLock } = await import('../channels/telegram.js');
  const { mkdtempSync, writeFileSync, rmSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'cake-lock-'));
  try {
    const release = acquireTelegramLock('tok', dir);
    const lock = join(dir, readdirSync(dir)[0]!);
    // Another live process (pid 1 always exists) holds it.
    writeFileSync(lock, '1\n');
    assert.throws(() => acquireTelegramLock('tok', dir), /already running/);
    // Holder gone: taken over.
    writeFileSync(lock, '999999999\n');
    const again = acquireTelegramLock('tok', dir);
    again();
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent: a failed model call becomes one plain sentence the owner can act on', async () => {
  const { apiErrorText } = await import('../src/agent.js');
  assert.match(apiErrorText('billing_error', 'openrouter'), /OpenRouter credit is too low.*openrouter\.ai\/settings\/credits/);
  assert.match(apiErrorText('billing_error', 'api'), /Anthropic API credit/);
  assert.match(apiErrorText('rate_limit', 'subscription'), /Claude is busy or rate-limited/);
  assert.match(apiErrorText('authentication_failed', 'openrouter'), /OpenRouter refused the key.*setup\.sh secret anthropic_auth_token$/);
  assert.match(apiErrorText('authentication_failed', 'subscription'), /secret claude_code_oauth_token$/);
  assert.match(apiErrorText('model_not_found', 'openrouter'), /\/settings/);
  assert.match(apiErrorText('something_new', 'api'), /model call failed \(Anthropic API\)/);
  for (const k of ['billing_error', 'rate_limit', 'authentication_failed', 'unknown']) assert.doesNotMatch(apiErrorText(k), /API Error|\d{3}/);
  // OpenRouter's 402 arrives as kind "unknown" (seen live): the status decides.
  const { errorKind } = await import('../src/agent.js');
  assert.equal(errorKind('unknown', 'API Error: 402 This request requires more credits, or fewer max_tokens.'), 'billing_error');
  assert.equal(errorKind('unknown', 'API Error: 429 Too many requests'), 'rate_limit');
  assert.equal(errorKind('server_error', 'API Error: 401 No auth credentials found'), 'authentication_failed');
  assert.equal(errorKind('unknown', 'API Error: 403 flagged by moderation'), 'unknown');
  assert.equal(errorKind('rate_limit', 'API Error: 402'), 'rate_limit', 'a specific kind from Claude Code is kept');
});

test('agent env: git in a group folder never reaches the install checkout; bot token stays out', async () => {
  const { childEnv } = await import('../src/agent.js');
  process.env.TELEGRAM_BOT_TOKEN = '123:abc';
  const env = childEnv();
  assert.equal(env.GIT_CEILING_DIRECTORIES, resolve(process.cwd()));
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined);
  delete process.env.TELEGRAM_BOT_TOKEN;
});

test('provider env: OpenRouter answers are capped at 32k tokens unless the owner set a cap', async () => {
  const { providerEnv } = await import('../src/provider.js');
  const saved = process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  assert.equal(providerEnv('openrouter').CLAUDE_CODE_MAX_OUTPUT_TOKENS, '32000');
  process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '8000';
  assert.equal(providerEnv('openrouter').CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8000');
  assert.deepEqual(providerEnv('api'), {});
  if (saved === undefined) delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS; else process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = saved;
});
