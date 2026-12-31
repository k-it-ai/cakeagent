import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { initDb, closeDb, setKv } from '../src/store.js';
import { initVaultWithKey } from '../src/vault.js';
import { configValue, setConfig, setSecret } from '../src/secrets.js';
import { parseJobResult, summarizeLog, isJobName, onJobDone, watchPendingJob } from '../src/jobs.js';
import { SPEECH_FILES } from '../src/stt.js';
import { mailPreset, validHost, validDavUrl } from '../src/connectors/setup.js';
import { parseQuestion, canAutoAnswer, callbackQuery, driveSetupTools, swapSections, versionAtLeast, remoteSection, rcloneError, driveReminder } from '../src/connectors/drivesetup.js';
import { driveConfigured, driveWritable } from '../src/connectors/drive.js';

let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'cakeagent-setup-')); initDb(tmp); initVaultWithKey(randomBytes(32)); });
after(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

test('config: .env wins, then chat settings, then vault passwords', () => {
  assert.equal(configValue('MAIL_IMAP_HOST', {}), null);
  setConfig('MAIL_IMAP_HOST', 'imap.example.org');
  assert.equal(configValue('MAIL_IMAP_HOST', {}), 'imap.example.org');
  assert.equal(configValue('MAIL_IMAP_HOST', { MAIL_IMAP_HOST: 'from.env.example' }), 'from.env.example');
  setSecret('mail_password', 'pw-123');
  assert.equal(configValue('MAIL_PASSWORD', {}), 'pw-123');
  assert.throws(() => setConfig('lower', 'x'));
  assert.throws(() => setConfig('A;B', 'x'));
});

test('jobs: only known jobs; stale results ignored', () => {
  assert.ok(isJobName('update'));
  assert.ok(!isJobName('uninstall'));
  assert.ok(!isJobName('../update'));
  const now = 1_800_000_000;
  assert.deepEqual(parseJobResult(JSON.stringify({ state: 'done', rc: 0, started: now + 1, finished: now + 60 }), now),
    { state: 'done', rc: 0, started: now + 1, finished: now + 60 });
  assert.equal(parseJobResult(JSON.stringify({ state: 'done', rc: 0, started: now - 3600 }), now), null, 'previous run');
  assert.equal(parseJobResult(JSON.stringify({ state: 'weird' }), now), null);
  assert.equal(parseJobResult('garbage', now), null);
});

test('jobs: the report is sent, then the bot\'s own follow-up runs', async () => {
  const dir = join(tmp, 'jobs');
  mkdirSync(dir);
  const now = Math.floor(Date.now() / 1000);
  setKv('job:pending', JSON.stringify({ name: 'voice', chatId: '42', requestedAt: now }));
  writeFileSync(join(dir, 'voice.json'), JSON.stringify({ job: 'voice', state: 'done', rc: 0, finished: now + 1 }));
  writeFileSync(join(dir, 'voice.log'), '✅ TinyASR\n');
  const events: string[] = [];
  const done = new Promise<void>(ok => onJobDone('voice', async (good, chatId) => { events.push(`follow-up ${good} ${chatId}`); ok(); }));
  watchPendingJob(async (chatId, text) => { events.push(`sent ${chatId} ${text.split('\n')[0]}`); }, 5, dir);
  await done;
  assert.deepEqual(events, ['sent 42 ✅ Speech recognition is installed.', 'follow-up true 42']);
});

test('jobs: one that was running already is followed, not given up at once', async () => {
  const dir = join(tmp, 'jobs2');
  mkdirSync(dir);
  const now = Math.floor(Date.now() / 1000);
  setKv('job:pending', JSON.stringify({ name: 'update', chatId: '42', requestedAt: 0, since: now }));
  writeFileSync(join(dir, 'update.json'), JSON.stringify({ job: 'update', state: 'running', started: now - 600 }));
  const sent: string[] = [];
  const stop = watchPendingJob(async (_, text) => { sent.push(text); }, 5, dir);
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(sent, []);
  writeFileSync(join(dir, 'update.json'), JSON.stringify({ job: 'update', state: 'done', rc: 0, finished: now }));
  while (!sent.length) await new Promise(r => setTimeout(r, 10));
  stop();
  assert.match(sent[0]!, /^✅ Update finished/);
});

test('voice: setup.sh downloads exactly the files the bot loads, each with a checksum', () => {
  const src = readFileSync(new URL('../setup.sh', import.meta.url), 'utf-8');
  const pinned = [...src.matchAll(/^(?:SPEECH_FILES=")?[0-9a-f]{64} (?:web|models)\/([\w.-]+?)(?:\.gz)?"?$/gm)].map(m => m[1]);
  assert.deepEqual(pinned.sort(), [...SPEECH_FILES].sort());
  assert.match(src, /^SPEECH_COMMIT="[0-9a-f]{40}"$/m);
});

test('jobs: log summary drops colors and npm noise', () => {
  const s = summarizeLog('\x1b[32mok\x1b[0m\nnpm warn deprecated x\nadded 12 packages\n\nDone.\n', 8);
  assert.equal(s, 'ok\nDone.');
  assert.equal(summarizeLog(Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n'), 3), 'l17\nl18\nl19');
});

test('mail setup: presets, aliases, OAuth-only providers', () => {
  assert.equal((mailPreset('a@me.com') as { smtp: string }).smtp, 'smtp.mail.me.com');
  assert.equal((mailPreset('a@icloud.com') as { smtpPort: number }).smtpPort, 587);
  assert.equal((mailPreset('a@GMX.de') as { imap: string }).imap, 'imap.gmx.net');
  assert.equal(mailPreset('a@outlook.com'), 'oauth');
  assert.equal(mailPreset('a@example.org'), null);
});

test('mail setup: server names must be public names', () => {
  assert.ok(validHost('imap.example.org'));
  for (const h of ['localhost', 'nas.local', 'mail.internal', '10.0.0.5', '127.0.0.1', 'exa mple.org', 'x', 'a..b']) {
    assert.ok(!validHost(h), h);
  }
  assert.ok(validDavUrl('https://caldav.icloud.com'));
  assert.ok(!validDavUrl('http://caldav.icloud.com'));
  assert.ok(!validDavUrl('https://user:pw@caldav.icloud.com'));
  assert.ok(!validDavUrl('https://192.168.1.2/dav'));
});

test('drive setup: rclone questions', () => {
  const q = parseQuestion('noise {"State":"s1","Option":{"Name":"config_type","DefaultStr":"personal"},"Error":""}');
  assert.equal(q?.State, 's1');
  assert.ok(q && canAutoAnswer(q));
  assert.equal(parseQuestion('no json'), null);
  assert.ok(!canAutoAnswer({ State: 's', Error: '', Option: { Name: 'config_2fa', DefaultStr: 'x' } }));
  assert.ok(!canAutoAnswer({ State: 's', Error: '', Option: { Name: 'pass', IsPassword: true, DefaultStr: 'x' } }));
  assert.ok(!canAutoAnswer({ State: 's', Error: '', Option: { Name: 'region', DefaultStr: '' } }));
  assert.ok(!canAutoAnswer({ State: '', Error: '', Option: null }));
});

test('drive setup: pasted callback must be our own loopback login', () => {
  const st = 'abc123';
  assert.equal(callbackQuery(`http://127.0.0.1:53682/?state=${st}&code=4/xyz&scope=drive`, st), 'state=abc123&code=4%2Fxyz&scope=drive');
  assert.equal(callbackQuery(`http://localhost:53682/?state=${st}&code=c`, st), 'state=abc123&code=c');
  assert.equal(callbackQuery(`http://127.0.0.1:53682/?state=other&code=c`, st), null, 'state mismatch');
  assert.equal(callbackQuery(`http://127.0.0.1:53682/?state=${st}`, st), null, 'no code');
  assert.equal(callbackQuery(`http://evil.example:53682/?state=${st}&code=c`, st), null);
  assert.equal(callbackQuery(`https://127.0.0.1:53682/?state=${st}&code=c`, st), null);
  assert.equal(callbackQuery(`http://127.0.0.1:8080/?state=${st}&code=c`, st), null);
  assert.equal(callbackQuery('not a url', st), null);
  assert.equal(callbackQuery(`http://127.0.0.1:53682/?state=${st}&code=c&Bad-Key=1`, st), 'state=abc123&code=c', 'odd keys dropped');
});

test('drive setup: rclone version check', () => {
  assert.ok(versionAtLeast('rclone v1.76.1', [1, 69]));
  assert.ok(versionAtLeast('rclone v1.69.0', [1, 69]));
  assert.ok(!versionAtLeast('rclone v1.60.1-DEV', [1, 69]));
  assert.ok(versionAtLeast('rclone v2.0.0', [1, 69]));
  assert.ok(!versionAtLeast('garbage', [1, 69]));
});

test('drive setup: rclone.conf sections refuse line breaks', () => {
  assert.equal(remoteSection('cloud', [['type', 'webdav'], ['user', 'bob']]), '[cloud]\ntype = webdav\nuser = bob\n');
  assert.throws(() => remoteSection('cloud', [['user', 'bob\n[evil]']]));
  assert.throws(() => remoteSection('cloud', [['Bad Key', 'x']]));
});

test('drive setup: rclone errors without usage text', () => {
  const stderr = 'Error: unknown flag\nUsage:\n  rclone config\nUse "rclone [command] --help" for more information.\n' +
    '2026/12/13 19:03:10 NOTICE: Fatal error: authSRPComplete: sign in failed: incorrect username or password\n';
  assert.equal(rcloneError(stderr), 'Error: unknown flag Fatal error: authSRPComplete: sign in failed: incorrect username or password');
  assert.equal(rcloneError(''), '');
});

test('drive: iCloud sign-in reminder from day 27, daytime, once a day', () => {
  const day = 86400_000;
  const noon = new Date(2026, 5, 10, 12, 0).getTime();
  setConfig('RCLONE_REMOTE', 'cloud');
  setConfig('RCLONE_PROVIDER', 'dropbox');
  setKv('drive:connected_at', String(noon - 29 * day));
  assert.equal(driveReminder(noon), null, 'only iCloud expires');
  setConfig('RCLONE_PROVIDER', 'iclouddrive');
  setKv('drive:connected_at', String(noon - 20 * day));
  assert.equal(driveReminder(noon), null, 'not yet');
  setKv('drive:connected_at', String(noon - 28 * day));
  assert.equal(driveReminder(new Date(2026, 5, 10, 23, 0).getTime()), null, 'not at night');
  assert.match(driveReminder(noon) ?? '', /runs out in 2 days/);
  assert.equal(driveReminder(noon + 3600_000), null, 'once a day');
  assert.match(driveReminder(noon + 2 * day) ?? '', /has run out/);
});

test('drive: iCloud Photos is read-only', () => {
  setConfig('RCLONE_REMOTE', 'cloud');
  setConfig('RCLONE_READONLY', '1');
  assert.equal(driveWritable({}), false);
  assert.equal(driveConfigured({}), true);
  setConfig('RCLONE_READONLY', '');
  assert.equal(driveWritable({}), true);
});

test('mail setup: a password stored over SSH (.env) counts like one from the chat', async () => {
  const { connectionTools } = await import('../src/connectors/setup.js');
  const state = {} as import('../src/types.js').RunState;
  const connect = connectionTools(state, () => {}).find(t => t.name === 'connect_mail')!;
  const call = async () => ((await connect.handler({ address: 'a@gmx.net', confirm: true }, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  const vaultFree = process.env.MAIL_PASSWORD;
  try {
    const { vaultDelete } = await import('../src/vault.js');
    vaultDelete('secret.mail_password');
    delete process.env.MAIL_PASSWORD;
    assert.match(await call(), /No password yet/);
    process.env.MAIL_PASSWORD = 'from-setup-sh';
    assert.doesNotMatch(await call(), /No password yet/, 'goes on to the approval card');
  } finally {
    if (vaultFree === undefined) delete process.env.MAIL_PASSWORD; else process.env.MAIL_PASSWORD = vaultFree;
  }
});

test('drive: the new section takes the old one\'s place, the others stay', () => {
  const conf = '[cloud]\ntype = drive\ntoken = old\n\n[backup]\ntype = webdav\n\n[cloud_new]\ntype = dropbox\ntoken = [cloud]\n';
  assert.equal(swapSections(conf, 'cloud_new', 'cloud'), '[backup]\ntype = webdav\n\n[cloud]\ntype = dropbox\ntoken = [cloud]\n');
  assert.equal(swapSections('[cloud]\ntype = drive\n', 'cloud_new', 'cloud'), null, 'nothing new: nothing is dropped');
  assert.equal(swapSections('[cloud_new]\ntype = drive\n', 'cloud_new', 'cloud'), '[cloud]\ntype = drive\n');
});

test('drive: the old connection stays until the new one has listed the drive', async (t) => {
  const { initApprovals, resolveApproval } = await import('../src/approvals.js');
  const { createRunState } = await import('../src/types.js');
  const dir = join(tmp, 'drive'), conf = join(dir, 'rclone', 'rclone.conf'), savedPath = process.env.PATH;
  mkdirSync(join(dir, 'rclone'), { recursive: true });
  const old = '[cloud]\ntype = drive\ntoken = old\n';
  writeFileSync(conf, old);
  // A stand-in rclone: listing works once the file "ok" exists.
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'rclone'), `#!/usr/bin/env node
const fs = require('node:fs'), a = process.argv.slice(2), conf = ${JSON.stringify(conf)};
if (a[0] === 'version') console.log('rclone v1.76.1');
else if (a[0] === 'obscure') console.log('OBSCURED');
else if (a[1] === 'delete') fs.writeFileSync(conf, fs.readFileSync(conf, 'utf-8').split(/^(?=\\[)/m).filter(s => !s.startsWith('[' + a[2] + ']')).join(''));
else if (a[1] === 'update') console.log(JSON.stringify({ State: '', Option: null, Error: '' }));
else if (a[0] === 'lsjson') { if (fs.existsSync(${JSON.stringify(join(dir, 'ok'))})) console.log('[]'); else { console.error('401 Unauthorized'); process.exit(1); } }
`, { mode: 0o755 });
  process.env.PATH = `${join(dir, 'bin')}:${savedPath}`;
  initApprovals({ send: async (_t, rows) => { const data = rows[0]![0]!.data; setImmediate(() => resolveApproval(data)); return 1; }, edit: async () => {} });
  t.after(() => { process.env.PATH = savedPath; initApprovals(null); setConfig('RCLONE_REMOTE', ''); });
  setConfig('RCLONE_REMOTE', 'cloud');
  setSecret('drive_password', 'app-pass');
  const connect = driveSetupTools(createRunState(), dir)[0]!;
  const call = async (args: object) => ((await connect.handler(args as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  const start = { action: 'start', provider: 'webdav', url: 'https://cloud.example.org/dav', user: 'sam' };

  assert.match(await call(start), /listing the drive failed[\s\S]*earlier connection stays in use/);
  assert.ok(readFileSync(conf, 'utf-8').startsWith(old), 'the old login is untouched');
  assert.match(await call({ action: 'cancel' }), /earlier connection stays in use/);
  assert.equal(readFileSync(conf, 'utf-8').trim(), old.trim());

  writeFileSync(join(dir, 'ok'), '');
  assert.match(await call(start), /connected and tested/);
  const now = readFileSync(conf, 'utf-8');
  assert.match(now, /^\[cloud\]\ntype = webdav\n/m);
  assert.doesNotMatch(now, /token = old|cloud_new/);
});

test('install: every Linux copy of Claude Code says which libc it is for, so npm installs only one', () => {
  const lock = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package-lock.json'), 'utf-8')) as { packages: Record<string, { libc?: string[] }> };
  const copies = Object.entries(lock.packages).filter(([name]) => name.includes('claude-agent-sdk-linux-'));
  assert.ok(copies.length >= 4);
  for (const [name, p] of copies) {
    assert.deepEqual(p.libc, [name.endsWith('-musl') ? 'musl' : 'glibc'],
      `${name}: put "libc" back into package-lock.json (npm 10 drops it), or 300 MB are installed twice`);
  }
});
