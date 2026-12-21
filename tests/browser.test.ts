import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserTools, looksLikeCard, readRegularFile, runArgs, stopBrowser, untrustedPage } from '../src/browser.js';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('browser: card numbers are recognised (Luhn), ordinary numbers are not', () => {
  assert.ok(looksLikeCard('4111 1111 1111 1111'));
  assert.ok(looksLikeCard('my card 5555-5555-5555-4444 exp 12/29'));
  assert.ok(!looksLikeCard('4111 1111 1111 1112'));
  assert.ok(!looksLikeCard('+49 30 1234567'));
  assert.ok(!looksLikeCard('Flight LH 1234 on 2026-12-24'));
});

test('browser: container runs locked down', () => {
  const a = runArgs().join(' ');
  for (const flag of ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', 'allow_host_loopback=false', '--pids-limit=512', '--rm']) {
    assert.ok(a.includes(flag), flag);
  }
  assert.ok(!a.includes('-v ') && !a.includes('--volume') && !a.includes('--privileged'));
});

test('browser: page content is marked untrusted and capped', () => {
  const t = untrustedPage('x'.repeat(50_000));
  assert.match(t, /^\[UNTRUSTED WEB PAGE/);
  assert.ok(t.length < 21_000);
});

test('browser: hand-off answers are scrubbed from page output for 30 minutes', async () => {
  const { rememberHandoff, scrubValues } = await import('../src/browser.js');
  const { scrubSecrets } = await import('../src/secrets.js');
  rememberHandoff('12', 0);
  rememberHandoff('481516', 1000);
  assert.ok(!scrubValues(1000).includes('12'), 'too short to scrub safely');
  assert.equal(scrubSecrets('Your code 481516 was accepted', scrubValues(1000)), 'Your code [secret] was accepted');
  assert.ok(!scrubValues(1000 + 31 * 60_000).includes('481516'), 'expires');
});

test('browser: a copied screenshot is read only if it is a small regular file (no link, device or pipe)', () => {
  const d = mkdtempSync(join(tmpdir(), 'cake-shot-'));
  try {
    writeFileSync(join(d, 'ok.png'), Buffer.from('89504e470d0a1a0a00', 'hex'));
    assert.equal(readRegularFile(join(d, 'ok.png'), 100).length, 9);
    writeFileSync(join(d, 'big.png'), Buffer.alloc(101));
    assert.throws(() => readRegularFile(join(d, 'big.png'), 100), /too large/);
    symlinkSync(join(d, 'ok.png'), join(d, 'link.png'));
    assert.throws(() => readRegularFile(join(d, 'link.png'), 100), /ELOOP/);
    symlinkSync('/dev/zero', join(d, 'zero.png'));
    assert.throws(() => readRegularFile(join(d, 'zero.png'), 100), /ELOOP/);
    execFileSync('mkfifo', [join(d, 'fifo.png')]);
    assert.throws(() => readRegularFile(join(d, 'fifo.png'), 100), /not a file/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('browser: no screenshot of a page where a stored password was typed', async (t) => {
  const { initDb, closeDb } = await import('../src/store.js');
  const { initVault } = await import('../src/vault.js');
  const { createLogin } = await import('../src/secrets.js');
  const { createRunState } = await import('../src/types.js');
  const dir = mkdtempSync(join(tmpdir(), 'cakeagent-browser-'));
  const savedPath = process.env.PATH;
  t.after(async () => { await stopBrowser(); process.env.PATH = savedPath; closeDb(); rmSync(dir, { recursive: true, force: true }); });
  // A stand-in podman: the page address comes from a file, screenshots are a few bytes.
  const url = join(dir, 'url');
  writeFileSync(join(dir, 'podman'), `#!/bin/sh
case "$*" in
  *"image inspect"*) echo 99 ;;
  *"get url"*) cat "${url}" ;;
  *"get attr"*) echo password ;;
  cp*) for last; do :; done; printf '\\211PNG\\r\\n\\032\\n' > "$last" ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${dir}:${savedPath}`;
  initDb(dir); initVault(dir);
  createLogin('shop.example', 'sam');
  const browse = browserTools(createRunState(), dir)[0]!;
  const call = async (args: object) => ((await browse.handler(args as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  writeFileSync(url, 'https://shop.example/login?x=1');
  assert.match(await call({ action: 'screenshot' }), /Screenshot saved/);
  assert.equal(await call({ action: 'fill_secret', ref: '@e1', text: 'login:shop.example' }), 'Filled.');
  assert.match(await call({ action: 'screenshot' }), /No screenshot/);
  writeFileSync(url, 'https://shop.example/account');
  assert.match(await call({ action: 'screenshot' }), /Screenshot saved/);
  writeFileSync(url, 'https://shop.example/login#again');
  assert.match(await call({ action: 'screenshot' }), /No screenshot/, 'going back does not help');
});
