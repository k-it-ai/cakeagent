import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { initDb, closeDb } from '../src/store.js';
import { initVaultWithKey } from '../src/vault.js';
import { configValue, setConfig, setSecret } from '../src/secrets.js';
import { parseJobResult, summarizeLog, isJobName } from '../src/jobs.js';
import { mailPreset, validHost, validCaldavUrl } from '../src/connectors/setup.js';
import { parseQuestion, canAutoAnswer, callbackQuery, versionAtLeast } from '../src/connectors/drivesetup.js';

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
  assert.ok(validCaldavUrl('https://caldav.icloud.com'));
  assert.ok(!validCaldavUrl('http://caldav.icloud.com'));
  assert.ok(!validCaldavUrl('https://user:pw@caldav.icloud.com'));
  assert.ok(!validCaldavUrl('https://192.168.1.2/dav'));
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
