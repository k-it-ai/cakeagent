import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IMAGE_VERSION, browserTools, looksLikeCard, runArgs, stopBrowser, untrustedPage } from '../src/browser.js';
import { readBytesNoFollow } from '../src/security.js';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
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
  for (const flag of ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', 'allow_host_loopback=false', '--rm']) {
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
    assert.equal(readBytesNoFollow(join(d, 'ok.png'), 100).data.length, 9);
    writeFileSync(join(d, 'big.png'), Buffer.alloc(101));
    assert.throws(() => readBytesNoFollow(join(d, 'big.png'), 100), /too large/);
    symlinkSync(join(d, 'ok.png'), join(d, 'link.png'));
    assert.throws(() => readBytesNoFollow(join(d, 'link.png'), 100), /ELOOP/);
    symlinkSync('/dev/zero', join(d, 'zero.png'));
    assert.throws(() => readBytesNoFollow(join(d, 'zero.png'), 100), /ELOOP/);
    execFileSync('mkfifo', [join(d, 'fifo.png')]);
    assert.throws(() => readBytesNoFollow(join(d, 'fifo.png'), 100), /not a regular file/);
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
  *" focus "*) for last; do :; done; echo "$last" > "${dir}/focus" ;;
  *" eval "*) grep -q @frame "${dir}/focus" || echo marked > "${dir}/mark" ;;
  *"get attr"*data-ca-*) [ -e "${dir}/mark" ] && echo 1; rm -f "${dir}/mark" ;;
  *"get attr"*) echo password ;;
  *" fill "*) echo "$*" >> "${dir}/filled" ;;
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
  // A field inside another website's frame never gets the password.
  assert.match(await call({ action: 'fill_secret', ref: '@frame1', text: 'login:shop.example' }), /embedded frame from another website/);
  assert.match(await call({ action: 'handoff', ref: '@frame1', text: 'the code from your phone' }), /not available here|embedded frame/);
  assert.ok(!existsSync(join(dir, 'filled')));
  assert.equal(await call({ action: 'fill_secret', ref: '@e1', text: 'login:shop.example' }), 'Filled.');
  assert.match(await call({ action: 'screenshot' }), /No screenshot/);
  writeFileSync(url, 'https://shop.example/account');
  assert.match(await call({ action: 'screenshot' }), /Screenshot saved/);
  writeFileSync(url, 'https://shop.example/login#again');
  assert.match(await call({ action: 'screenshot' }), /No screenshot/, 'going back does not help');

  // While the owner browses in the chat, a background task does not take the browser away.
  const task = createRunState();
  task.scheduleId = 7;
  const inTask = async (args: object) => ((await browserTools(task, dir)[0]!.handler(args as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  assert.match(await inTask({ action: 'url' }), /owner is using the browser/);
  assert.equal(await call({ action: 'close' }), 'Browser closed; its cookies are gone, saved files stay.');
  assert.doesNotMatch(await inTask({ action: 'url' }), /owner is using/);
  const next = createRunState();
  next.scheduleId = 8;
  assert.doesNotMatch(((await browserTools(next, dir)[0]!.handler({ action: 'url' } as never, {})) as { content: Array<{ text: string }> }).content[0]!.text, /using the browser/, 'the next task gets it at once');
});

test('browser: the owner\'s own login needs their tap, and the page is checked again after it', async (t) => {
  const { initDb, closeDb } = await import('../src/store.js');
  const { initVault } = await import('../src/vault.js');
  const { createLogin, getSecret, storeLogin } = await import('../src/secrets.js');
  const { initApprovals, resolveApproval } = await import('../src/approvals.js');
  const { createRunState } = await import('../src/types.js');
  const dir = mkdtempSync(join(tmpdir(), 'cakeagent-login-'));
  const savedPath = process.env.PATH;
  t.after(async () => { await stopBrowser(); initApprovals(null); process.env.PATH = savedPath; closeDb(); rmSync(dir, { recursive: true, force: true }); });
  const url = join(dir, 'url');
  writeFileSync(join(dir, 'podman'), `#!/bin/sh
case "$*" in
  *"image inspect"*) echo 99 ;;
  *"get url"*) cat "${url}" ;;
  *"get attr"*data-ca-*) echo 1 ;;
  *"get attr"*) echo password ;;
  *"get value"*) cat "${dir}/value" ;;
  *" fill "*) echo "$*" >> "${dir}/filled" ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${dir}:${savedPath}`;
  initDb(dir); initVault(dir);
  storeLogin('phone.example', 'anna', 'my own passw0rd', true);
  createLogin('shop.example', 'bot');
  const cards: string[] = [];
  let answer = 'y';
  let meanwhile = () => {};
  initApprovals({
    send: async (text, buttons) => { cards.push(text); setImmediate(() => { meanwhile(); resolveApproval(buttons[0]![answer === 'y' ? 0 : 1]!.data!); }); return 1; },
    edit: async () => {},
  });
  const call = async (args: object) => ((await browserTools(createRunState(), dir)[0]!.handler(args as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  const filled = () => existsSync(join(dir, 'filled')) ? readFileSync(join(dir, 'filled'), 'utf-8') : '';
  const signIn = () => call({ action: 'fill_secret', ref: '@e1', text: 'login:phone.example' });

  writeFileSync(url, 'https://evil.example/login');
  assert.match(await signIn(), /not on phone\.example/);
  assert.equal(cards.length, 0, 'the wrong page is not worth a question');
  writeFileSync(url, 'https://login.phone.example/in?session=1');
  answer = 'n';
  assert.match(await signIn(), /said no/);
  answer = 'y';
  meanwhile = () => writeFileSync(url, 'https://evil.example/login');
  assert.match(await signIn(), /not on phone\.example/, 'moved away while the card was open');
  assert.equal(filled(), '');
  meanwhile = () => {};
  writeFileSync(url, 'https://login.phone.example/in?session=1');
  assert.equal(await signIn(), 'Filled.');
  assert.match(cards.at(-1)!, /Sign in to phone\.example[\s\S]*User: anna\nPage: https:\/\/login\.phone\.example\/in\n/);
  assert.ok(!cards.join().includes('my own passw0rd'));
  assert.match(filled(), /my own passw0rd/);
  const asked = cards.length;
  assert.equal(await call({ action: 'fill_secret', ref: '@e2', text: 'login-user:phone.example' }), 'Filled.');
  writeFileSync(url, 'https://shop.example/login');
  assert.equal(await call({ action: 'fill_secret', ref: '@e1', text: 'login:shop.example' }), 'Filled.');
  assert.equal(cards.length, asked, 'no card for the user name, nor for an account the bot made');

  // A typed password does not come back as a "key".
  writeFileSync(join(dir, 'value'), 'my own passw0rd'.replaceAll(' ', ''));
  storeLogin('phone.example', 'anna', 'myownpassw0rd', true);
  assert.match(await call({ action: 'capture_secret', ref: '@e1', text: 'mcp_x_key' }), /already gave/);
  assert.equal(getSecret('mcp_x_key'), null);
});

test('browser: download keeps only a real PDF of a sane size, under a name of our own, and only in the chat', async (t) => {
  const { initDb, closeDb, listAuditEvents } = await import('../src/store.js');
  const { initVault } = await import('../src/vault.js');
  const { createRunState } = await import('../src/types.js');
  const dir = mkdtempSync(join(tmpdir(), 'cakeagent-download-'));
  const savedPath = process.env.PATH;
  t.after(async () => { await stopBrowser(); process.env.PATH = savedPath; closeDb(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'podman'), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  *"image inspect"*) echo 99 ;;
  *"get url"*) echo 'https://portal.example/bills?session=abc' ;;
  *" download @e9 "*) echo 'Operation timed out' >&2; exit 1 ;;
  cp*) for last; do :; done; cp -P "${dir}/file" "$last" ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${dir}:${savedPath}`;
  initDb(dir); initVault(dir);
  const call = async (args: object, state = createRunState()) =>
    ((await browserTools(state, dir)[0]!.handler({ action: 'download', ...args } as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  const saved = () => existsSync(join(dir, 'downloads')) ? readdirSync(join(dir, 'downloads')) : [];

  writeFileSync(join(dir, 'file'), '<html>%PDF-1.4');
  assert.match(await call({ ref: '@e1' }), /Nothing saved \(not a PDF\)/);
  writeFileSync(join(dir, 'file'), Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(20 * 1024 * 1024)]));
  assert.match(await call({ ref: '@e1' }), /Nothing saved .*too large/);
  rmSync(join(dir, 'file'));
  writeFileSync(join(dir, 'host-file'), '%PDF-of the host');
  symlinkSync(join(dir, 'host-file'), join(dir, 'file'));
  assert.match(await call({ ref: '@e1' }), /Nothing saved/, 'a planted link is not followed');
  rmSync(join(dir, 'file'));
  assert.match(await call({ ref: '@e9' }), /Nothing saved .*timed out/);
  assert.match(await call({}), /needs the ref/);
  writeFileSync(join(dir, 'file'), '%PDF-1.4 bill');
  const task = createRunState();
  task.scheduleId = 7;
  assert.match(await call({ ref: '@e1' }, task), /Not in a background task/);
  assert.deepEqual(saved(), []);

  const answer = await call({ ref: '@e1' });
  assert.equal(saved().length, 1);
  assert.match(saved()[0]!, /^browser-\d+\.pdf$/);
  assert.ok(answer.includes(join(dir, 'downloads', saved()[0]!)));
  assert.equal(readFileSync(join(dir, 'downloads', saved()[0]!), 'utf-8'), '%PDF-1.4 bill');
  assert.deepEqual(readdirSync(join(dir, 'browser')), [], 'nothing stays in between');
  assert.match(readFileSync(join(dir, 'calls'), 'utf-8'), /rm -f \/tmp\/browser-\d+\.pdf/, 'nor in the container');
  const log = JSON.stringify(listAuditEvents());
  assert.match(log, /browse_download/);
  assert.doesNotMatch(log, /session=abc/, 'no session ids in the log');
});

test('browser: the image label and the version the code asks for go together', () => {
  const file = readFileSync(join(import.meta.dirname, '..', 'container', 'browser.Containerfile'), 'utf-8');
  assert.equal(Number(/cakeagent\.browser\.version="(\d+)"/.exec(file)?.[1]), IMAGE_VERSION);
});
