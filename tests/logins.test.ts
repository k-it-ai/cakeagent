// 2FA codes, keys taken out of web pages, /logins and the export.
import { test, after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { closeDb, getKv, initDb, listAuditEvents, setKv } from '../src/store.js';
import { initVaultWithKey, vaultDelete, vaultList } from '../src/vault.js';
import { allSecretValues, createLogin, getLogin, listLogins, resolveSecretRef, scrubOwnerText, scrubSecrets, secretTools, setSecret, storeLogin, storeTotp } from '../src/secrets.js';
import { parseTotp, setupKey, totpCode, totpUri } from '../src/totp.js';
import { hideKeys, showsKeys } from '../src/pagekeys.js';
import { LOGIN_MARK, handleLoginButton, hideLogin, initLogins, loginCard, loginsView } from '../src/logins.js';
import { loginsCsv } from '../src/export.js';
import { browserTools, rememberHandoff, stopBrowser } from '../src/browser.js';
import { initApprovals, resolveApproval } from '../src/approvals.js';
import { createRunState } from '../src/types.js';

const KEY = 'JBSWY3DPEHPK3PXP';
// Made-up keys, put together here so that no scanner takes them for real ones.
const fake = (prefix: string, body = '4eC39HqLyjWDarjtT1zdp7dc') => prefix + body;
const API_KEY = fake('sk_live_');
const vaultKey = randomBytes(32);
let dir: string;
before(() => { dir = mkdtempSync(join(tmpdir(), 'cakeagent-logins-')); initDb(dir); initVaultWithKey(vaultKey); });
beforeEach(() => { for (const e of vaultList()) vaultDelete(e.name); });
after(() => { initApprovals(null); closeDb(); rmSync(dir, { recursive: true, force: true }); });

test('2FA codes: the values of RFC 6238', () => {
  const base32 = (s: string) => {
    let bits = '';
    for (const b of Buffer.from(s)) bits += b.toString(2).padStart(8, '0');
    return bits.match(/.{1,5}/g)!.map(x => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(x.padEnd(5, '0'), 2)]).join('');
  };
  const seed = '1234567890123456789012345678901234567890123456789012345678901234';
  const table: Array<[number, string, string, string]> = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [i, [algorithm, bytes]] of ([['SHA1', 20], ['SHA256', 32], ['SHA512', 64]] as const).entries()) {
    const t = parseTotp(`otpauth://totp/x?secret=${base32(seed.slice(0, bytes))}&algorithm=${algorithm}&digits=8`)!;
    for (const row of table) assert.equal(totpCode(t, row[0] * 1000).code, row[i + 1], `${algorithm} at ${row[0]}`);
  }
  const plain = parseTotp(KEY)!;
  assert.equal(totpCode(plain, 59_999).seconds, 1);
  assert.equal(totpCode(plain, 60_000).seconds, 30);
  assert.match(totpCode(plain).code, /^\d{6}$/);
});

test('2FA setup keys: what counts as one', () => {
  assert.equal(parseTotp(' jbsw y3dp-ehpk 3pxp== ')!.secret, KEY);
  const uri = totpUri(parseTotp(KEY)!, 'shop.example', 'a b@x.test');
  assert.equal(uri, `otpauth://totp/shop.example:a%20b%40x.test?secret=${KEY}&issuer=shop.example`);
  assert.equal(setupKey(uri), KEY);
  const odd = totpUri(parseTotp(`otpauth://totp/x?secret=${KEY}&digits=8&period=60&algorithm=SHA256`)!, 's.example', 'u');
  assert.deepEqual(parseTotp(odd), { secret: KEY, algorithm: 'SHA256', digits: 8, period: 60 });
  assert.equal(setupKey(odd), odd, 'the key alone would give wrong codes');
  for (const bad of ['', 'JBSWY3DP', 'JBSWY3DPEHPK3PX1', 'otpauth://hotp/x?secret=' + KEY, 'otpauth://totp/x', `otpauth://totp/x?secret=${KEY}&digits=20`,
    `otpauth://totp/x?secret=${KEY}&period=0`, `otpauth://totp/x?secret=${KEY}&algorithm=MD5`, 'A'.repeat(300)]) assert.equal(parseTotp(bad), null, bad);
});

const hide = (s: string) => { const got: string[] = []; return { out: hideKeys(s, v => got.push(v)), got }; };

test('keys on a page are replaced before the model reads them', () => {
  const setup = (key: string) => `Set up two-factor authentication\nEnter this key by hand:\n${key}\nThen type the 6-digit code.`;
  for (const key of [KEY, 'JBSW Y3DP EHPK 3PXP', 'jbsw y3dp ehpk 3pxp', 'ABCDEFGHIJKLMNOP', 'JBSW-Y3DP-EHPK-3PXP', 'JBSW Y3DP EHPK 3PXP JBSW Y3DP PX',
    `otpauth://totp/x?secret=${KEY}`, 'gezdgnbvgy3tqojqgezdgnbvgy3tqojq']) {
    const { out, got } = hide(setup(key));
    assert.equal(out, setup('[hidden 2FA setup key 1]'), key);
    assert.deepEqual(got, [key]);
    assert.ok(parseTotp(got[0]!), key);
  }
  for (const key of [API_KEY, fake('ghp_', '16C7e42F292c6912E7710c838347Ae178B4a'), fake('AKIA', 'IOSFODNN7EXAMPLE'), '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    fake('sk-proj-'), fake('xoxb-', '123456789012-abcdefABCDEF123456'), '5f4dcc3b5aa765d61d8327deb882cf99', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P', 'k'.repeat(300) + 'A1' + 'b'.repeat(400), KEY]) {
    const { out, got } = hide(`- textbox "API key" [ref=e4]: ${key}\n- button "Copy" [ref=e5]`);
    assert.equal(out, '- textbox "API key" [ref=e4]: [hidden key 1]\n- button "Copy" [ref=e5]', key);
    assert.deepEqual(got, [key]);
  }
  assert.deepEqual(hide('2FA: enter this code jbsw y3dp ehpk 3pxp'), { out: '2FA: enter this code [hidden 2FA setup key 1]', got: ['jbsw y3dp ehpk 3pxp'] });
  for (const [text, out] of [['2FA: copy jbsw y3dp ehpk 3pxp into your app', '2FA: copy [hidden 2FA setup key 1] into your app'],
    ['2FA: scan this code jbsw y3dp ehpk 3pxp then type the code', '2FA: scan this code [hidden 2FA setup key 1] then type the code'],
    ['2FA: your main code jbsw y3dp ehpk 3pxp once done', '2FA: your main code [hidden 2FA setup key 1] once done']]) {
    assert.deepEqual(hide(text!), { out, got: ['jbsw y3dp ehpk 3pxp'] });
  }
  for (const url of ['https://hooks.slack.com/services/' + 'T00000000/B00000000/abc', 'https://discord.com/api/webhooks/1/x', 'https://user:pass@files.example/x',
    'https://calendar.google.com/calendar/ical/sam%40x.test/private-0a1b2c/basic.ics']) assert.deepEqual(hide(`Copy ${url} now`), { out: 'Copy [hidden key 1] now', got: [url] });
  // Wider gaps, other group sizes, one group per line; tokens cut by "-" and "_"; addresses with a key in them.
  for (const key of ['JBSWY 3DPEH PK3PX PJBSW', 'JBSWY3DP EHPK3PXP JBSWY3DP', 'JBSW  Y3DP  EHPK  3PXP', 'JBSW\nY3DP\nEHPK\n3PXP']) {
    const { out, got } = hide(`Two-factor authentication\nKey: ${key}\nSave it`);
    assert.equal(out, 'Two-factor authentication\nKey: [hidden 2FA setup key 1]\nSave it', key);
    assert.equal(parseTotp(got[0]!)!.secret, key.replace(/\s/g, ''));
  }
  assert.equal(hide('Token: aB3dE-fG9hJkL2_mN4pQr-S7tUvW1xYz_0aBcD').out, 'Token: [hidden key 1]');
  for (const url of [`https://img.example/qr?data=otpauth%3A%2F%2Ftotp%2Fx%3Fsecret%3D${KEY}`, 'https://api.example/x?access_token=4eC39HqLyjWDarjtT1zdp7dc&a=1']) assert.equal(hide(`img ${url} end`).out, 'img [hidden key 1] end');
  const codes = hide('Save your recovery codes\na1b2c3d4e5\n8f3k-29dk\n1234 5678\nDone');
  assert.equal(codes.out, 'Save your recovery codes\n[hidden recovery code]\n[hidden recovery code]\n[hidden recovery code]\nDone');
  // Letters only: recognised by standing alone, more than one of a kind.
  const H = '[hidden recovery code]';
  assert.equal(hide('Backup codes: qkdjw-mxpzt lwrtz-bnmkj\n1. htrwp-bnzcx\n- text: abcdefghjk\n- text: qwrtzpsdfg\nDownload\nContinue\nThis page is read-only, see self-help\nKeep them safe-side and password secured').out,
    `Backup codes: ${H} ${H}\n1. ${H}\n- text: ${H}\n- text: ${H}\nDownload\nContinue\nThis page is read-only, see self-help\nKeep them safe-side and password secured`);
});

test('ordinary page text stays readable', () => {
  const page = `Hotel Adlon Kempinski Berlin from 349,00 € until 2026-12-31 https://www.hotel.example/en/rooms?id=3f2504e0-4f89-41d3-9a0c-0305e82c3301&s=Ab3dEf6hIj9kLmNoPqRsT
the-best-hotels-in-berlin-2026 api-documentation2024 /en/rooms/deluxe-suite-2026 Donaudampfschifffahrtsgesellschaft Order 302-1234567-8901234
IBAN DE89370400440532013000 VAT DE123456789 parcel 1Z999AA10123456784 phone +49 30 1234567 mail first.last-name-long@some-company.example
this that them with some more four word text and ROOM WITH VIEW ONLY [ref=e12] CODE-2026 ABCDEFGHIJKLMNOPQ`;
  assert.equal(hide(page).out, page);
  assert.equal(showsKeys(page), false);
  assert.equal(showsKeys('Two-factor authentication: scan this QR code with your app'), false);
  assert.equal(showsKeys('Two-factor authentication\nTURN IT ON NOW\nSTEP 2 OPEN YOUR APP\nWith-Your-Phone-Open-The-App-And-Scan-2026 https://x.example/login?key=value&token=abc'), false);
  assert.equal(showsKeys('Two-factor authentication: scan this QR code with your app', true), true, 'a picture would show the code');
});

test('a login keeps its 2FA key when the password changes, and pages never show it', () => {
  createLogin('shop.example', 'sam');
  assert.equal(resolveSecretRef('login-code:shop.example'), null);
  assert.equal(storeTotp('shop.example', 'not a key'), null);
  assert.equal(storeTotp('other.example', KEY), null);
  assert.ok(storeTotp('shop.example', 'jbsw y3dp ehpk 3pxp'));
  const code = resolveSecretRef('login-code:shop.example')!;
  assert.deepEqual([code.kind, code.value, code.site], ['code', totpCode(parseTotp(KEY)!).code, 'shop.example']);
  assert.ok(!JSON.stringify(listLogins()).includes(KEY));
  assert.equal(listLogins()[0]!.totp, true);
  assert.equal(scrubSecrets(`key ${KEY}.`), 'key [secret].');
  assert.ok(allSecretValues().every(v => v.length >= 6), 'an empty value would scrub everything');
  // A second setup the website may not accept: the key before it stays readable.
  const KEY2 = 'KRSXG5CTMVRXEZLU', KEY3 = 'MFRGGZDFMZTWQ2LK';
  storeTotp('shop.example', KEY2); storeTotp('shop.example', KEY2); storeTotp('shop.example', KEY3);
  const card = loginCard(button('shop.example'))!.text;
  assert.ok(card.includes(`\`${KEY3}\``) && card.includes(`did not take the new one: \`${KEY2}\`, \`${KEY}\``), card);
  assert.equal(scrubSecrets(`${KEY} ${KEY2} ${KEY3}`), '[secret] [secret] [secret]');
  assert.ok(!JSON.stringify(listLogins()).includes(KEY));
  storeLogin('shop.example', 'sam', 'a new passw0rd', true);
  assert.ok(getLogin('shop.example')!.totp);
  storeLogin('shop.example', 'someone else', 'a new passw0rd', true);
  assert.equal(getLogin('shop.example')!.totp, undefined);
});

test('the owner\'s own words stay, stored passwords do not', () => {
  storeLogin('a.example', 'a', 'berlin', true); storeLogin('b.example', 'b', '123456', true); storeLogin('c.example', 'c', 'p+w)1/[x', true);
  const { password } = createLogin('d.example', 'd'); storeTotp('d.example', 'ABCDEFGHIJKLMNOP');
  assert.equal(scrubOwnerText('a hotel in berlin, call 0171123456789'), 'a hotel in berlin, call 0171123456789');
  assert.equal(scrubOwnerText(`pin 123456, p+w)1/[x or x${password}x, ABCDEFGHIJKLMNOP`), 'pin [secret], [secret] or x[secret]x, [secret]');
});

test('deleting a login with 2FA always asks', async () => {
  let cards: string[] = [], answer = 1;
  initApprovals({ send: async (text, b) => { cards.push(text); setImmediate(() => resolveApproval(b[0]![answer]!.data!)); return 1; }, edit: async () => {} });
  const forget = async (name: string) => ((await secretTools(createRunState(), '1').find(t => t.name === 'forget_secret')!.handler({ name } as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  createLogin('plain.example', 'sam');
  assert.equal(await forget('login:plain.example'), 'Deleted.');
  assert.deepEqual(cards, []);
  createLogin('shop.example', 'sam'); storeTotp('shop.example', KEY);
  assert.match(await forget('login:https://www.shop.example/'), /did not approve/);
  assert.match(cards[0]!, /nobody can sign in/);
  assert.ok(getLogin('shop.example'));
  answer = 0;
  assert.equal(await forget('login:shop.example'), 'Deleted.');
  cards = [];
});

const button = (site: string) => `lg:${createHash('sha256').update(site).digest('hex').slice(0, 16)}`;

test('/logins: a list without passwords, one login per tap, the owner\'s own password never', () => {
  assert.match(loginsView().text, /No website logins/);
  const shop = createLogin('shop.example', 'sam`x');
  storeTotp('shop.example', KEY);
  storeLogin('phone.example', 'anna', 'my own passw0rd', true);
  const v = loginsView();
  assert.ok(!v.text.includes(shop.password) && !v.text.includes('my own passw0rd') && !v.text.includes(KEY));
  assert.match(v.text, /shop\.example — `samʼx` · 2FA/);
  assert.match(v.text, /phone\.example — `anna` · your own/);
  assert.deepEqual(v.buttons.flat().map(b => b.data), [button('phone.example'), button('shop.example')]);
  assert.deepEqual(loginsView(' SHOP').buttons.flat().map(b => b.data), [button('shop.example')]);
  assert.match(loginsView('nothing').text, /None with that name/);

  const card = loginCard(button('shop.example'), 59_000)!;
  assert.ok(card.text.startsWith(LOGIN_MARK));
  for (const part of [`Password: \`${shop.password}\``, `\`${totpCode(parseTotp(KEY)!, 59_000).code}\` (1 s left)`, `\`${KEY}\``]) assert.ok(card.text.includes(part), part);
  const own = loginCard(button('phone.example'))!;
  assert.ok(!own.text.includes('my own passw0rd'));
  assert.equal(loginCard(button('gone.example')), null);

  for (let i = 0; i < 60; i++) storeLogin(`${'x'.repeat(46)}${i}.example`, 'u'.repeat(200), 'some passw0rd');
  const long = loginsView();
  assert.equal(long.buttons.length, 25);
  assert.ok(long.text.length < 4000, String(long.text.length));
  assert.match(long.text, /and 37 more/);
});

test('/logins: hidden again after its time, on a tap, before the next one, and after a restart', async () => {
  const shop = createLogin('shop.example', 'sam');
  createLogin('b.example', 'sam');
  const screen = new Map<number, string>();
  let works = true;
  initLogins({ edit: async (id, v) => { if (works) screen.set(id, v.text); return works; }, remove: async (id) => works && screen.delete(id) });
  const shows = (id: number) => (screen.get(id) ?? '').startsWith(LOGIN_MARK);

  assert.equal(await handleLoginButton(button('shop.example'), 5, 40), '');
  assert.ok(screen.get(5)!.includes(shop.password));
  await new Promise(r => setTimeout(r, 90));
  assert.match(screen.get(5)!, /Your logins/);
  assert.equal(getKv('login_shown'), null);

  await handleLoginButton(button('shop.example'), 5);
  await handleLoginButton(button('b.example'), 6);
  assert.deepEqual([shows(5), shows(6)], [false, true], 'one at a time');
  assert.equal(await handleLoginButton('lg:hide', 6), 'Hidden');
  assert.equal(shows(6), false);
  assert.match(await handleLoginButton(button('gone.example'), 6), /Not stored any more/);

  // The timer's edit answers late, while the owner already taps the next one.
  let answer = () => {};
  initLogins({ edit: async (id, v) => { screen.set(id, v.text); if (!v.text.startsWith(LOGIN_MARK)) await new Promise<void>(r => { answer = r; setTimeout(r, 30); }); return true; }, remove: async () => true });
  await handleLoginButton(button('shop.example'), 5, 10);
  await new Promise(r => setTimeout(r, 20));
  const next = handleLoginButton(button('b.example'), 5, 40);
  answer(); await next;
  assert.equal(getKv('login_shown'), '5', 'still noted as shown');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(shows(5), false);
  initLogins({ edit: async (id, v) => { if (works) screen.set(id, v.text); return works; }, remove: async (id) => works && screen.delete(id) });

  // What the last process left on the screen.
  screen.set(7, LOGIN_MARK); setKv('login_shown', '7');
  await hideLogin();
  assert.equal(shows(7), false);
  // Telegram out of reach: remembered until it worked.
  works = false;
  assert.match(await handleLoginButton(button('shop.example'), 8, 20), /did not take it/);
  screen.set(8, LOGIN_MARK);   // it arrived after all
  await new Promise(r => setTimeout(r, 50));
  assert.equal(getKv('login_shown'), '8');
  works = true; await hideLogin();
  assert.equal(shows(8), false);
  const log = JSON.stringify(listAuditEvents());
  assert.match(log, /login_shown/);
  assert.ok(!log.includes(shop.password));
});

test('export: a CSV other password apps read', () => {
  storeLogin('a.example', 'x, "y"', '=1+1,"q" ', true);
  createLogin('shop.example', 'sam'); storeTotp('shop.example', KEY);
  setSecret('vapi_api_key', 'not a login 123');
  const pw = getLogin('shop.example')!.password;
  const want = 'Title,URL,Username,Password,Notes,OTPAuth\n' +
    'a.example,https://a.example/,"x, ""y""","=1+1,""q"" ",,\n' +
    `shop.example,https://shop.example/,sam,${pw},,otpauth://totp/shop.example:sam?secret=${KEY}&issuer=shop.example\n`;
  assert.deepEqual(loginsCsv(), { csv: want, count: 2 });

  // As setup.sh runs it: the key on stdin, only the file on stdout.
  const run = (key: Buffer, data = dir) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/export.ts')],
    { input: key, encoding: 'utf-8', env: { PATH: process.env.PATH, DATA_DIR: data } });
  const ok = run(vaultKey);
  assert.deepEqual([ok.status, ok.stdout, ok.stderr], [0, want, '2 logins exported.\n']);
  for (const key of [randomBytes(32), Buffer.alloc(0)]) {
    const r = run(key);
    assert.deepEqual([r.status, r.stdout], [1, '']);
    assert.match(r.stderr, /Nothing exported/);
  }
  const elsewhere = mkdtempSync(join(tmpdir(), 'nodb-'));
  assert.match(run(vaultKey, elsewhere).stderr, /Nothing exported: No database in/);
  assert.deepEqual(readdirSync(elsewhere), [], 'no empty database is made');
});

test('browser: the model stores and uses a 2FA key it never sees', async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'cakeagent-2fa-'));
  const savedPath = process.env.PATH;
  t.after(async () => { await stopBrowser(); process.env.PATH = savedPath; rmSync(bin, { recursive: true, force: true }); });
  const put = (name: string, s: string) => writeFileSync(join(bin, name), s);
  writeFileSync(join(bin, 'podman'), `#!/bin/sh
case "$*" in
  *"image inspect"*) echo 99 ;;
  *"get url"*) cat "${bin}/url"; if [ -e "${bin}/moves" ]; then echo https://my.shop.example/2fa > "${bin}/url"; fi ;;
  *"get attr"*data-ca-*) echo 1 ;;
  *"get attr"*) echo text ;;
  *"get text"*) cat "${bin}/element" ;;
  *" fill "*) echo "$*" >> "${bin}/filled" ;;
  *" read"*) cat "${bin}/page" ;;
  *" snapshot"*) echo '- button "Next" [ref=e1]' ;;
  *" screenshot "*) touch "${bin}/shot" ;;
  cp*) for last; do :; done; printf '\\211PNG\\r\\n\\032\\n' > "$last" ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;
  const cards: string[] = [];
  let answer = 0;
  initApprovals({ send: async (text, b) => { cards.push(text); setImmediate(() => resolveApproval(b[0]![answer]!.data!)); return 1; }, edit: async () => {} });
  const said: string[] = [];
  const call = async (args: object, state = createRunState()) => {
    const r = ((await browserTools(state, dir)[0]!.handler(args as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
    said.push(r);
    return r;
  };
  createLogin('shop.example', 'sam');
  storeLogin('bank.example', 'anna', 'my own passw0rd', true);
  put('url', 'https://my.shop.example/2fa'); put('element', 'jbsw y3dp ehpk 3pxp');
  put('page', `Two-step verification\nScan the QR code or enter this key:\n${KEY}\nYour API key: ${API_KEY}`);

  const page = await call({ action: 'read' });
  const n = Number(/\[hidden 2FA setup key (\d+)\]/.exec(page)![1]);
  const api = Number(/\[hidden key (\d+)\]/.exec(page)![1]);
  assert.equal(await call({ action: 'read' }), page, 'the same numbers when read again');
  assert.match(await call({ action: 'screenshot' }), /No screenshot/);
  assert.equal(existsSync(join(bin, 'shot')), false);
  assert.match(await call({ action: 'fill_secret', ref: '@e1', text: 'login-code:shop.example' }), /No 2FA key stored/);

  const save = (extra: object) => call({ action: 'save_2fa', text: 'login:shop.example', ...extra });
  assert.match(await save({}), /needs key/);
  assert.match(await save({ key: 999 }), /No such key/);
  assert.match(await save({ key: api }), /not a 2FA setup key/);
  assert.match(await call({ action: 'save_2fa', key: n, text: 'login:bank.example' }), /Only for a login you created/);
  assert.match(await save({ key: n }).then(() => call({ action: 'save_2fa', key: n, text: 'login:none.example' })), /Only for a login you created/);
  vaultDelete('login.shop.example'); createLogin('shop.example', 'sam'); cards.length = 0;
  put('url', 'https://evil.example/');
  assert.match(await save({ key: n }), /not on shop\.example/);
  assert.match(await call({ action: 'capture_secret', key: api, text: 'some_key' }), /No such key/, 'a number belongs to its website');
  // The page moved on between its text and its address: the number is good for no website.
  writeFileSync(join(bin, 'moves'), '');
  const other = fake('sk_live_', '9zK31HqLyjWDarjtT1zdp7dc');
  put('page', `Key: ${other}`);
  const moved = Number(/\[hidden key (\d+)\]/.exec(await call({ action: 'read' }))![1]);
  rmSync(join(bin, 'moves'));
  for (const url of ['https://my.shop.example/2fa', 'https://evil.example/']) {
    put('url', url);
    assert.match(await call({ action: 'capture_secret', key: moved, text: 'some_key' }), /No such key/);
  }
  put('url', 'https://my.shop.example/2fa');
  const task = createRunState(); task.scheduleId = 3;
  assert.match(await call({ action: 'save_2fa', key: n, text: 'login:shop.example' }, task), /Not in a background task/);
  assert.deepEqual(cards, []);
  answer = 1;
  assert.match(await save({ key: n }), /did not confirm/);
  assert.equal(getLogin('shop.example')!.totp, undefined);
  answer = 0;
  assert.match(await save({ key: n }), /2FA key stored/);
  assert.match(cards[1]!, /Turn on 2FA for shop\.example/);
  assert.ok(!cards.join().includes(KEY));

  assert.equal(await call({ action: 'fill_secret', ref: '@e1', text: 'login-code:shop.example' }), 'Filled.');
  const code = /fill @e1 -- (\d{6})\n/.exec(readFileSync(join(bin, 'filled'), 'utf-8'))![1]!;
  assert.equal(totpCode(parseTotp(KEY)!).code, code, 'never typed in its last seconds');
  put('page', `You typed ${code}. Your key was ${KEY}.`);
  assert.doesNotMatch(await call({ action: 'read' }), new RegExp(`${code}|${KEY}`));
  put('url', 'https://evil.example/');
  assert.match(await call({ action: 'fill_secret', ref: '@e1', text: 'login-code:shop.example' }), /not on shop\.example/);

  put('url', 'https://my.shop.example/2fa');
  assert.match(await call({ action: 'capture_secret', key: api, text: 'shop_key' }), /Stored as "shop_key"/);
  assert.ok(allSecretValues().includes(API_KEY));
  put('page', `Key: ${other}`);
  const second = Number(/\[hidden key (\d+)\]/.exec(await call({ action: 'read' }))![1]);
  assert.match(await call({ action: 'capture_secret', key: second, text: 'shop_key' }), /Stored/);
  assert.match(cards.at(-1)!, /Replaces the key stored under this name/);
  setSecret('short_key', 'pin-4711'); put('page', 'Your key: pin-4711'); put('url', 'https://my.shop.example/key');
  assert.match(await call({ action: 'screenshot' }), /No screenshot/, 'a stored value counts too, whatever its shape');
  rememberHandoff('2026');
  put('page', 'Just a hotel in 2026'); put('url', 'https://my.shop.example/rooms');
  assert.match(await call({ action: 'screenshot' }), /Screenshot saved/);
  const all = said.join('\n').toUpperCase();
  for (const secret of [KEY, 'JBSW Y3DP', 'SK_LIVE_4EC', code]) assert.ok(!all.includes(secret), secret);
  assert.ok(!JSON.stringify(listAuditEvents()).includes(KEY));
});
