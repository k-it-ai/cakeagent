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
  assert.equal(await interceptSecret('42', 'remind me to call Anna', 13), false);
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
