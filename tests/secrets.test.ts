import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { initDb, closeDb } from '../src/store.js';
import { initVaultWithKey, vaultList } from '../src/vault.js';
import {
  siteOf, urlMatchesSite, generatePassword, createLogin, getLogin, listLogins, scrubSecrets, allSecretValues,
  resolveSecretRef, getSecret, setSecret, configValue, plausibleSecret,
  initSecretCapture, requestSecret, requestAnswer, interceptSecret, captureActive, cancelAllCaptures,
} from '../src/secrets.js';

let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'cakeagent-sec-')); initDb(tmp); initVaultWithKey(randomBytes(32)); });
after(() => { initSecretCapture(null); closeDb(); rmSync(tmp, { recursive: true, force: true }); });

test('secrets: sites and URLs', () => {
  assert.equal(siteOf('https://www.Dashboard.vapi.ai/signup?x=1'), 'dashboard.vapi.ai');
  assert.equal(siteOf('vapi.ai'), 'vapi.ai');
  assert.equal(siteOf('not a site'), null);
  assert.equal(urlMatchesSite('https://dashboard.vapi.ai/login', 'vapi.ai'), true);
  assert.equal(urlMatchesSite('https://vapi.ai/', 'vapi.ai'), true);
  assert.equal(urlMatchesSite('http://vapi.ai/', 'vapi.ai'), false, 'https only');
  assert.equal(urlMatchesSite('https://vapi.ai.evil.com/', 'vapi.ai'), false);
  assert.equal(urlMatchesSite('https://evilvapi.ai/', 'vapi.ai'), false);
});

test('secrets: generated passwords are long and mixed', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const p = generatePassword();
    assert.equal(p.length, 20);
    assert.match(p, /[a-z]/); assert.match(p, /[A-Z]/); assert.match(p, /[0-9]/); assert.match(p, /[-_.!#%+]/);
    seen.add(p);
  }
  assert.equal(seen.size, 50);
});

test('secrets: generated passwords — cryptographic source, every character and position equally likely', async (t) => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/secrets.ts', import.meta.url), 'utf-8');
  assert.match(source, /import \{ randomInt \} from 'node:crypto'/);
  assert.doesNotMatch(source, /Math\.random/);
  // Even a predictable Math.random changes nothing.
  t.mock.method(Math, 'random', () => 0.5);
  const N = 40_000, L = 20;
  const all = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789-_.!#%+';
  assert.equal(new Set(all).size, 64);
  const seen = new Set<string>();
  const at = Array.from({ length: L }, () => new Map<string, number>());
  const pairs = new Map<string, number>();
  for (let i = 0; i < N; i++) {
    const p = generatePassword();
    seen.add(p);
    for (let j = 0; j < L; j++) {
      assert.ok(all.includes(p[j]!));
      at[j]!.set(p[j]!, (at[j]!.get(p[j]!) ?? 0) + 1);
    }
    const twins = [...p].filter((c, j) => c === p[j + 1]).length;
    pairs.set('same as the one before', (pairs.get('same as the one before') ?? 0) + twins);
  }
  assert.equal(seen.size, N, 'never the same twice');
  // "Every kind present" makes the smaller kinds (digits, symbols) a little
  // more common than 1/64: by the exact share, computed here.
  const sizes = [25, 24, 8, 7];
  const share = (without: number[], left: number) => ((64 - without.reduce((a, b) => a + b, 0)) / 64) ** left;
  const subsets = (xs: number[]): number[][] => xs.reduce<number[][]>((a, x) => [...a, ...a.map(s => [...s, x])], [[]]);
  const ok = (missing: number[], left: number) => subsets(missing).reduce((sum, s) => sum + (-1) ** s.length * share(s, left), 0);
  for (const [j, counts] of at.entries()) {
    let chi = 0;
    for (const c of all) {
      const kind = /[a-z]/.test(c) ? 0 : /[A-Z]/.test(c) ? 1 : /\d/.test(c) ? 2 : 3;
      const expected = N / 64 * ok(sizes.filter((_, k) => k !== kind), L - 1) / ok(sizes, L);
      chi += ((counts.get(c) ?? 0) - expected) ** 2 / expected;
    }
    // 63 degrees of freedom: above 140 happens by chance about once in 10 million.
    assert.ok(chi < 140, `position ${j}: chi² ${chi.toFixed(0)}`);
  }
  const twins = pairs.get('same as the one before')! / (N * (L - 1));
  assert.ok(Math.abs(twins - 1 / 64) < 0.001, `neighbours are independent: ${twins}`);
  assert.ok(Math.log2(64 ** L * ok(sizes, L)) > 119, 'over 119 bits');
});

test('secrets: a stored login — bound to its website, unreadable without the key, gone after deletion', async () => {
  const { storeLogin, secretTools } = await import('../src/secrets.js');
  const { createRunState } = await import('../src/types.js');
  const { getDb } = await import('../src/store.js');
  const row = (site: string) => getDb().prepare('SELECT iv, tag, data FROM vault WHERE name = ?').get(`login.${site}`) as Record<'iv' | 'tag' | 'data', Buffer>;
  const odd = ' pässwörd "\'\\`<&>%00 {"site":"evil.example"} 🔑 ';
  storeLogin('odd.example', 'user "x"', odd, true);
  assert.equal(getLogin('odd.example')!.password, odd, 'every character survives');
  assert.equal(getLogin('odd.example')!.site, 'odd.example');
  // The same login twice: other random value, other bytes.
  const first = row('odd.example');
  storeLogin('odd.example', 'user "x"', odd, true);
  assert.ok(!first.iv.equals(row('odd.example').iv) && !first.data.equals(row('odd.example').data));
  // A row copied to another site, or changed by one bit, opens nothing.
  const good = row('odd.example');
  getDb().prepare("INSERT INTO vault SELECT 'login.evil.example', kind, iv, tag, data, updated_at FROM vault WHERE name = 'login.odd.example'").run();
  assert.equal(resolveSecretRef('login:evil.example'), null);
  getDb().prepare("DELETE FROM vault WHERE name = 'login.evil.example'").run();
  for (const part of ['iv', 'tag', 'data'] as const) {
    const bad = Buffer.from(good[part]); bad[0]! ^= 1;
    getDb().prepare(`UPDATE vault SET ${part} = ? WHERE name = 'login.odd.example'`).run(bad);
    assert.equal(resolveSecretRef('login:odd.example'), null, `changed ${part}`);
    getDb().prepare(`UPDATE vault SET ${part} = ? WHERE name = 'login.odd.example'`).run(good[part]);
  }
  assert.equal(getLogin('odd.example')!.password, odd);
  // A login is for its site and what lies below it, not for a neighbour or the parent.
  storeLogin('login.bank.example', 'u', 'pw-0123456789', true);
  assert.equal(resolveSecretRef('login:bank.example'), null);
  assert.equal(resolveSecretRef('login:other.bank.example'), null);
  assert.equal(urlMatchesSite('https://bank.example/', 'login.bank.example'), false);
  assert.equal(urlMatchesSite('https://login.bank.example@evil.example/', 'login.bank.example'), false);
  assert.equal(urlMatchesSite('https://evil.example/login.bank.example', 'login.bank.example'), false);
  // Names too long for the vault are refused, not cut (two could become one).
  assert.equal(siteOf(`${'a'.repeat(47)}.example.com`), null);
  assert.ok(siteOf(`${'a'.repeat(46)}.example.com`));
  // Forgotten is forgotten.
  const forget = secretTools(createRunState(), '42').find(x => x.name === 'forget_secret')!;
  for (const site of ['odd.example', 'login.bank.example']) {
    await forget.handler({ name: `login:${site}` } as never, {});
    assert.equal(getLogin(site), null);
    assert.equal(row(site), undefined);
  }
});

test('secrets: logins round-trip through the vault and are scrubbed from output', () => {
  const l = createLogin('vapi.ai', 'owner@example.org');
  assert.deepEqual(getLogin('vapi.ai'), l);
  assert.deepEqual(listLogins().map(x => x.site), ['vapi.ai']);
  assert.ok(!JSON.stringify(listLogins()).includes(l.password), 'list never shows passwords');
  assert.equal(resolveSecretRef('login:vapi.ai')!.value, l.password);
  assert.equal(resolveSecretRef('login-user:vapi.ai')!.value, 'owner@example.org');
  assert.equal(resolveSecretRef('login:other.com'), null);
  assert.equal(resolveSecretRef('vapi_api_key'), null);
  assert.equal(scrubSecrets(`page says ${l.password}!`), 'page says [secret]!');
});

test('secrets: keys — vault fallback behind env, plausibility', () => {
  assert.ok(plausibleSecret('abc'));
  assert.ok(plausibleSecret('line one\nline two'));
  assert.equal(plausibleSecret('pass phrase with spaces'), null, 'passwords may contain spaces');
  assert.equal(plausibleSecret('sk_live_0123456789abcdef'), null);
  setSecret('vapi_api_key', 'vk-0123456789abcdef');
  assert.equal(getSecret('vapi_api_key'), 'vk-0123456789abcdef');
  assert.equal(configValue('VAPI_API_KEY', {}), 'vk-0123456789abcdef');
  assert.equal(configValue('VAPI_API_KEY', { VAPI_API_KEY: 'from-env' }), 'from-env');
  assert.ok(allSecretValues().includes('vk-0123456789abcdef'));
  assert.ok(vaultList().every(e => !JSON.stringify(e).includes('vk-0123456789abcdef')));
});

function fakeChat() {
  const sent: string[] = []; const deleted: number[] = [];
  initSecretCapture({ send: async (_c, t) => { sent.push(t); }, deleteMessage: async (_c, id) => { deleted.push(id); return true; } });
  return { sent, deleted };
}

test('secrets: capture stores the next message, deletes it, never passes it on', async () => {
  const chat = fakeChat();
  const p = requestSecret('42', 'twilio_auth_token', 'Twilio auth token', '');
  await new Promise(r => setImmediate(r));
  assert.equal(captureActive('42'), true);
  assert.match(chat.sent[0], /setup\.sh secret twilio_auth_token/);
  assert.equal(await interceptSecret('7', 'other chat', 1), false, 'other chats untouched');
  assert.equal(await interceptSecret('42', 'abc', 10), true, 'implausible value is swallowed, not processed');
  assert.deepEqual(chat.deleted, [10]);
  assert.equal(captureActive('42'), true, 'still waiting after a bad value');
  assert.equal(await interceptSecret('42', 'tok_0123456789abcdef', 11), true);
  assert.equal(await p, 'saved');
  assert.deepEqual(chat.deleted, [10, 11]);
  assert.equal(getSecret('twilio_auth_token'), 'tok_0123456789abcdef');
  assert.ok(!chat.sent.some(t => t.includes('tok_0123456789abcdef')));
  assert.equal(await interceptSecret('42', 'normal message', 12), false, 'capture is over');
});

test('secrets: the owner\'s own login — asked for by website, stored, marked, replaced', async () => {
  const { secretTools } = await import('../src/secrets.js');
  const { createRunState } = await import('../src/types.js');
  const tools = (extra = {}) => secretTools(Object.assign(createRunState(), extra), '42');
  const call = async (name: string, args: object, extra = {}) =>
    ((await tools(extra).find(t => t.name === name)!.handler(args as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  const chat = fakeChat();
  const save = async (password: string, args = { site: 'https://login.phone.example/start', username: 'anna@example.org\nWebsite: bank.example' }) => {
    const r = call('save_login', args);
    await new Promise(done => setImmediate(done));
    assert.equal(await interceptSecret('42', password, 30), true);
    return r;
  };
  assert.match(await save('my own passw0rd'), /stored; you will never see/);
  assert.match(chat.sent[0]!, /Website: `login\.phone\.example`\nUser: `anna@example\.org Website: bank\.example`\n/, 'no line of its own for the user name');
  assert.doesNotMatch(chat.sent[0]!, /replaces|setup\.sh/);
  assert.deepEqual(chat.deleted, [30]);
  assert.ok(!chat.sent.some(t => t.includes('my own passw0rd')));
  const ref = resolveSecretRef('login:login.phone.example')!;
  assert.deepEqual([ref.value, ref.own], ['my own passw0rd', true]);
  assert.ok(allSecretValues().includes('my own passw0rd'));
  const list = await call('list_logins', {});
  assert.match(list, /login\.phone\.example \(.*the owner's account, stored/);
  assert.ok(!list.includes('my own passw0rd') && !JSON.stringify(listLogins()).includes('my own passw0rd'));

  assert.match(await save('a newer passw0rd'), /stored/);
  assert.match(chat.sent.join(), /This replaces the login stored for/);
  assert.equal(getLogin('login.phone.example')!.password, 'a newer passw0rd');
  assert.match(await save('/cancel'), /cancelled/);
  assert.equal(getLogin('login.phone.example')!.password, 'a newer passw0rd', 'cancel keeps the old one');
  // A suffix that thousands of websites share is not a website.
  for (const site of ['co.uk', 'com.au', 'https://www.com.de/']) assert.match(await call('save_login', { site, username: 'x' }), /not look like/, site);
  assert.equal(siteOf('go.com'), 'go.com');
  for (const extra of [{ scheduleId: 3 }, { allowedTools: ['x'] }]) assert.match(await call('save_login', { site: 'a.example', username: 'x' }, extra), /Not in a background task/);
  assert.equal(captureActive('42'), false);
  createLogin('made.example', 'bot');
  assert.equal(resolveSecretRef('login:made.example')!.own, false);
});

test('secrets: a message Telegram did not delete is said so', async () => {
  const sent: string[] = [];
  initSecretCapture({ send: async (_c, t) => { sent.push(t); }, deleteMessage: async () => false });
  const p = requestSecret('42', 'some_key', 'Key', '');
  await new Promise(r => setImmediate(r));
  await interceptSecret('42', 'abc', 40);
  await interceptSecret('42', 'key_0123456789', 41);
  assert.equal(await p, 'saved');
  assert.equal(sent.filter(t => /could not delete your message/.test(t)).length, 2);
  assert.ok(!sent.slice(1).some(t => /I deleted/.test(t)));
});

test('secrets: one sent too late or during a restart is deleted unread, never a normal message', async () => {
  const { closeLeftCapture } = await import('../src/secrets.js');
  const { createRunState, endOwnerWaits } = await import('../src/types.js');
  const { getKv } = await import('../src/store.js');
  const chat = fakeChat();
  // Timeout: said so; what was on its way is dropped; later messages are normal.
  assert.equal(await requestSecret('42', 'late_key', 'Key', '', undefined, 20), 'timeout');
  assert.match(chat.sent.at(-1)!, /no longer wait[\s\S]*Don't send it now/);
  assert.equal(await interceptSecret('42', 'pw_0123456789', 50), true);
  assert.deepEqual(chat.deleted, [50]);
  assert.match(chat.sent.at(-1)!, /nobody read it, not even the AI/);
  assert.equal(await interceptSecret('42', '/status', 51), false, 'commands still run');
  assert.equal(await interceptSecret('42', 'hello', 52, Date.now() + 60_000), false);
  assert.equal(getKv('secret_wait:42'), null);
  // Restart: the mark survives, and the next start closes it.
  const p = requestSecret('42', 'late_key', 'Key', '');
  await new Promise(r => setImmediate(r));
  cancelAllCaptures();
  assert.equal(await p, 'cancelled');
  assert.equal(getKv('secret_wait:42'), 'open');
  const down = Date.now();
  closeLeftCapture('42');
  assert.match(chat.sent.at(-1)!, /I was restarted/);
  assert.equal(await interceptSecret('42', 'pw_0123456789', 53, down), true);
  assert.equal(await interceptSecret('42', 'pw again', 54, down), true, 'all of what was sent meanwhile');
  assert.equal(await interceptSecret('42', 'hello', 55, Date.now() + 60_000), false);
  const quiet = chat.sent.length;
  closeLeftCapture('42');
  assert.equal(chat.sent.length, quiet, 'nothing open: nothing said');
  // The run failed or was stopped by its button: said so.
  const state = createRunState();
  const q = requestSecret('42', 'late_key', 'Key', '', state);
  await new Promise(r => setImmediate(r));
  endOwnerWaits(state);
  assert.equal(await q, 'cancelled');
  assert.match(chat.sent.at(-1)!, /That task has ended/);
  assert.equal(getSecret('late_key'), null);
  await interceptSecret('42', 'hello', 56, Date.now() + 60_000);
  // Answered or cancelled by the owner: no such mark.
  const r = requestSecret('42', 'late_key', 'Key', '');
  await new Promise(done => setImmediate(done));
  await interceptSecret('42', 'key_0123456789', 57);
  assert.equal(await r, 'saved');
  assert.equal(getKv('secret_wait:42'), null);
});

test('secrets: a capture ends with the run that asked (Stop), so the next message is normal', async () => {
  fakeChat();
  const { createRunState, endOwnerWaits } = await import('../src/types.js');
  const state = createRunState();
  const p = requestSecret('42', 'vapi_api_key', 'Vapi key', '', state);
  await new Promise(r => setImmediate(r));
  assert.equal(captureActive('42'), true);
  endOwnerWaits(state);
  assert.equal(await p, 'cancelled');
  assert.equal(captureActive('42'), false);
  assert.equal(await interceptSecret('42', 'remind me to call Anna', 13, Date.now() + 2000), false);
});

test('secrets: a sign-in page shared from the browser keeps only its address', async () => {
  fakeChat();
  const p = requestSecret('42', 'oauth_reply', 'the address of that page', '');
  await new Promise(r => setImmediate(r));
  assert.equal(await interceptSecret('42', 'Cannot connect\nhttp://127.0.0.1:53683/callback?code=c0de&state=s7', 20), true);
  assert.equal(await p, 'saved');
  assert.equal(getSecret('oauth_reply'), 'http://127.0.0.1:53683/callback?code=c0de&state=s7');
});

test('secrets: /cancel is swallowed; other commands end capture and still run', async () => {
  fakeChat();
  let p = requestSecret('42', 'sip_password', 'SIP password', '');
  await new Promise(r => setImmediate(r));
  assert.equal(await interceptSecret('42', '/cancel', 1), true);
  assert.equal(await p, 'cancelled');
  p = requestSecret('42', 'sip_password', 'SIP password', '');
  await new Promise(r => setImmediate(r));
  assert.equal(await interceptSecret('42', '/stop', 2), false);
  assert.equal(await p, 'cancelled');
  p = requestSecret('42', 'sip_password', 'SIP password', '', undefined, 20);
  assert.equal(await p, 'timeout');
  p = requestSecret('42', 'sip_password', 'SIP password', '');
  await new Promise(r => setImmediate(r));
  cancelAllCaptures();
  assert.equal(await p, 'cancelled');
  assert.equal(getSecret('sip_password'), null);
});

test('secrets: hand-off answer is deleted, not stored, and only returned to the caller', async () => {
  const sent: string[] = []; const deleted: number[] = []; const files: string[] = [];
  initSecretCapture({
    send: async (_c, t) => { sent.push(t); },
    deleteMessage: async (_c, id) => { deleted.push(id); return true; },
    sendFile: async (_c, path, caption) => { files.push(`${path}|${caption}`); },
  });
  const before = allSecretValues().length;
  let p = requestAnswer('42', 'I need your help on *bank.de*: the SMS code', '/tmp/x.png');
  await new Promise(r => setImmediate(r));
  assert.match(files[0]!, /^\/tmp\/x\.png\|🙋 I need your help on \*bank\.de\*/);
  assert.equal(await interceptSecret('42', '', 5), true, 'empty: asked again');
  assert.equal(captureActive('42'), true);
  assert.equal(await interceptSecret('42', '481 516', 6), true);
  assert.equal(await p, '481 516');
  assert.deepEqual(deleted, [5, 6]);
  assert.equal(allSecretValues().length, before, 'nothing stored');
  assert.ok(!sent.some(t => t.includes('481 516')));
  p = requestAnswer('42', 'approve in your app', null);
  await new Promise(r => setImmediate(r));
  assert.equal(await interceptSecret('42', '/cancel', 7), true);
  assert.equal(await p, null);
  assert.equal(await requestAnswer('42', 'x', null, undefined, 20), null, 'timeout');
});

test('secrets: a new capture ends the old one; the old timeout cannot drop the new one', async () => {
  fakeChat();
  const first = requestAnswer('42', 'first', null, undefined, 30);
  await new Promise(r => setImmediate(r));
  const second = requestSecret('42', 'sip_password', 'SIP password', '');
  await new Promise(r => setImmediate(r));
  assert.equal(await first, null, 'the first capture ended at once');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(captureActive('42'), true, 'still capturing after the first timeout passed');
  assert.equal(await interceptSecret('42', 'pw_0123456789', 9), true, 'the secret is still intercepted');
  assert.equal(await second, 'saved');
});

test('scrubSecrets: also the URL-, form- and HTML-encoded value', async () => {
  const { scrubSecrets } = await import('../src/secrets.js');
  const pw = 'Ab3#k!x y&<';
  const out = scrubSecrets(`q=${encodeURIComponent(pw)} f=${encodeURIComponent(pw).replace(/%20/g, '+')} h=Ab3#k!x y&amp;&lt; raw=${pw}`, [pw]);
  assert.equal(out, 'q=[secret] f=[secret] h=[secret] raw=[secret]');
});

test('ask_secret: a background task never takes the owner\'s next message', async () => {
  const { secretTools, captureActive } = await import('../src/secrets.js');
  const { createRunState } = await import('../src/types.js');
  for (const extra of [{ scheduleId: 3 }, { allowedTools: ['mcp__cakeagent__ask_secret'] }]) {
    const ask = secretTools(Object.assign(createRunState(), extra), '7').find(t => t.name === 'ask_secret')!;
    const r = await ask.handler({ name: 'some_key', label: 'Some key' } as never, {}) as { content: Array<{ text: string }> };
    assert.match(r.content[0]!.text, /Not in a background task/);
    assert.equal(captureActive('7'), false);
  }
});

test('secrets: a new mail password waits until connect_mail has tried it', async () => {
  const { newPassword, keepNewPassword } = await import('../src/secrets.js');
  const chat = fakeChat();
  setSecret('mail_password', 'the-old-mailbox');
  const p = requestSecret('42', 'mail_password', 'app password', '');
  await new Promise(r => setImmediate(r));
  assert.match(chat.sent[0]!, /setup\.sh secret mail_password`/);
  await interceptSecret('42', 'the-new-mailbox', 60);
  assert.equal(await p, 'saved');
  assert.deepEqual([getSecret('mail_password'), newPassword('MAIL_PASSWORD')], ['the-old-mailbox', 'the-new-mailbox']);
  keepNewPassword('mail_password');
  assert.deepEqual([getSecret('mail_password'), getSecret('mail_password_new')], ['the-new-mailbox', null]);
  keepNewPassword('mail_password');
  assert.equal(getSecret('mail_password'), 'the-new-mailbox');
});

test('secrets: a picture is no password; the time running out while a message is deleted stores nothing', async () => {
  const chat = fakeChat();
  const p = requestSecret('42', 'pic_key', 'Key', '');
  await new Promise(r => setImmediate(r));
  assert.equal(await interceptSecret('42', undefined, 70), true);
  assert.match(chat.sent.at(-1)!, /as a text message/);
  assert.equal(getSecret('pic_key'), null);
  await interceptSecret('42', '/cancel', 71);
  assert.equal(await p, 'cancelled');

  const sent: string[] = [];
  initSecretCapture({ send: async (_c, t) => { sent.push(t); }, deleteMessage: async () => { await new Promise(r => setTimeout(r, 80)); return true; } });
  const late = requestSecret('42', 'late_two', 'Key', '', undefined, 30);
  await new Promise(r => setImmediate(r));
  assert.equal(await interceptSecret('42', 'pw_0123456789', 72), true);
  assert.equal(await late, 'timeout');
  assert.equal(getSecret('late_two'), null);
  assert.match(sent.at(-1)!, /nothing was stored/);
});

test('secrets: two captures started at the same moment: the first one ends, none is left hanging', async () => {
  fakeChat();
  const results = [requestSecret('42', 'one_key', 'One', ''), requestSecret('42', 'two_key', 'Two', '')];
  await new Promise(r => setImmediate(r));
  assert.equal(await results[0], 'cancelled');
  await interceptSecret('42', 'val_0123456789', 80);
  assert.equal(await results[1], 'saved');
  assert.deepEqual([getSecret('one_key'), getSecret('two_key')], [null, 'val_0123456789']);
});
