import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as store from '../src/store.js';
import { activeProvider, modelChanged, modelCommand, modelEnv, modelProblem, openRouterKey, settingsView, usableModels, useProvider } from '../src/settings.js';
import { DEFAULT_MODEL, MODELS, helperModel, providerEnv } from '../src/provider.js';

const CREDENTIALS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENROUTER_API_KEY'];
const saved = Object.fromEntries(CREDENTIALS.map(k => [k, process.env[k]]));
const realFetch = globalThis.fetch;
let tmp: string;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'cakeagent-settings-')); store.initDb(tmp); });
beforeEach(() => {
  for (const k of CREDENTIALS) delete process.env[k];
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-own';
  process.env.OPENROUTER_API_KEY = 'sk-or-key';
  store.setKv('model:provider', ''); store.setKv('model:last:openrouter', '');
  store.saveSettings({ ...store.loadSettings(), model: DEFAULT_MODEL });
});
after(() => {
  globalThis.fetch = realFetch;
  for (const k of CREDENTIALS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  store.closeDb(); rmSync(tmp, { recursive: true, force: true });
});

const model = (id: string, extra: object = {}) => ({ id, name: `Name ${id}`, created: 1, context_length: 262_144, pricing: { prompt: '0.0000005', completion: '0.00000225' },
  supported_parameters: ['tools'], architecture: { output_modalities: ['text'] }, ...extra });

test('settings: only the owner\'s switch leads to OpenRouter, and without its key the own provider answers', () => {
  assert.equal(modelEnv(), process.env, 'nothing chosen: .env as it is');
  assert.equal(activeProvider(), 'subscription');
  useProvider('openrouter');
  assert.equal(activeProvider(), 'openrouter');
  const env = modelEnv();
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-or-key');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'the subscription never goes to OpenRouter');
  assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-own');
  delete process.env.OPENROUTER_API_KEY;
  assert.equal(activeProvider(), 'subscription');
});

test('settings: each provider keeps its model, and a switch starts a new conversation', () => {
  store.saveSettings({ ...store.loadSettings(), model: MODELS.opus });
  store.setSession('s1');
  useProvider('openrouter');
  assert.equal(store.loadSettings().model, MODELS.opus);
  assert.notEqual(store.getSession(), 's1');
  store.saveSettings({ ...store.loadSettings(), model: 'moonshotai/kimi-k3' });
  useProvider('own');
  assert.equal(store.loadSettings().model, MODELS.opus);
  useProvider('openrouter');
  assert.equal(store.loadSettings().model, 'moonshotai/kimi-k3');
  // A tap on the provider already in use changes nothing.
  store.setSession('s2');
  useProvider('openrouter');
  assert.equal(store.getSession(), 's2');
  // Between Claude models the conversation goes on, to another vendor it does not.
  assert.equal(modelChanged(MODELS.opus, 'anthropic/claude-haiku-5.5'), false);
  assert.equal(store.getSession(), 's2');
  assert.equal(modelChanged(MODELS.opus, 'moonshotai/kimi-k3'), true);
  assert.notEqual(store.getSession(), 's2');
});

test('settings: a run under way cannot bring back the conversation a switch has ended', () => {
  store.newConversation();
  const started = store.getSession() ?? undefined;
  store.newConversation();
  const current = store.getSession();
  store.replaceSession(started, 'written-by-the-old-run');
  assert.equal(store.getSession(), current);
  assert.equal(store.resumable(current ?? undefined), undefined, 'the mark is no conversation');
  store.replaceSession(current ?? undefined, 'next');
  assert.equal(store.getSession(), 'next');
  assert.equal(store.resumable('next'), 'next');
});

test('settings: the model list keeps what can do this work', () => {
  const ids = usableModels([
    model('a/good'), model('a/free:free', { pricing: { prompt: '0', completion: '0' } }),
    model('a/no-tools', { supported_parameters: ['temperature'] }), model('a/small', { context_length: 128_000 }),
    model('a/image', { architecture: { output_modalities: ['image'] } }), model('a/good:batch'), model('~a/latest'),
    model('openrouter/auto', { pricing: { prompt: '-1', completion: '-1' } }), model(`a/${'x'.repeat(70)}`), model('a/no-price', { pricing: undefined }), {},
  ]);
  assert.deepEqual(ids.map(m => [m.id, m.price]), [['a/good', '$0.5 in / $2.25 out'], ['a/free:free', 'free']]);
  assert.deepEqual(usableModels(null), []);
});

test('settings: /model by family, by word, by id', async () => {
  assert.match((await modelCommand('')).text, /claude-sonnet-5-6` through Claude subscription/);
  assert.match((await modelCommand(' Opus ')).text, /^Model: `claude-opus-5-6`\.$/);
  assert.match((await modelCommand('kimi')).text, /come through OpenRouter/);
  assert.match(await modelProblem('a/good') ?? '', /needs OpenRouter/);
  assert.equal(store.loadSettings().model, MODELS.opus);

  useProvider('openrouter');
  globalThis.fetch = async () => { throw new Error('offline'); };
  assert.match((await modelCommand('kimi')).text, /could not ask OpenRouter.*offline/);
  const long = `vendor/${'k'.repeat(52)}`;
  globalThis.fetch = async () => Response.json({ data: [...Array.from({ length: 9 }, (_, i) => model(`moonshotai/kimi-k${i}`, { created: i })), model(long), model('a/other:free', { pricing: { prompt: '0', completion: '0' } })] });
  const found = await modelCommand('kimi');
  assert.match(found.text, /8 of 9/);
  assert.equal(found.buttons.length, 8);
  assert.equal(found.buttons[0]![0]!.data, 'mdl:moonshotai/kimi-k8', 'newest first');
  const longest = (await modelCommand('kkkk')).buttons[0]![0]!.data;
  assert.ok(Buffer.byteLength(longest) <= 64, 'fits a Telegram button');
  assert.match((await modelCommand('free')).text, /a\/other:free/);
  assert.match((await modelCommand('nothing-like-this')).text, /No model with that name/);
  assert.equal(store.loadSettings().model, MODELS.opus, 'searching changes nothing');

  store.setSession('s3');
  assert.match((await modelCommand('moonshotai/kimi-k3')).text, /new conversation starts[\s\S]*built for Claude[\s\S]*Haiku/);
  assert.equal(store.loadSettings().model, 'moonshotai/kimi-k3');
  assert.notEqual(store.getSession(), 's3');
  assert.match((await modelCommand('a/other:free')).text, /daily limit[\s\S]*may keep what you send/);
  assert.equal(await modelProblem('a/other:free'), null);
  assert.match(await modelProblem('a/unknown') ?? '', /has no model "a\/unknown"/);
});

test('settings: the key check tells a refused key from an unreachable OpenRouter', async () => {
  const sent: string[] = [];
  const answer = (status: number) => { globalThis.fetch = async (url, init) => { sent.push(`${String(url)} ${new Headers(init?.headers).get('authorization')}`); return Response.json({ data: {} }, { status }); }; };
  answer(200); assert.equal(await openRouterKey(), 'ok');
  assert.deepEqual(sent, ['https://openrouter.ai/api/v1/key Bearer sk-or-key']);
  answer(401); assert.equal(await openRouterKey(), 'refused');
  answer(503); await assert.rejects(openRouterKey(), /HTTP 503/);
  delete process.env.OPENROUTER_API_KEY;
  assert.equal(await openRouterKey(), 'missing');
});

test('settings: the menu shows who answers; an OpenRouter installation has no switch', () => {
  const labels = () => settingsView(store.loadSettings()).buttons.flat().map(b => b.text);
  assert.ok(labels().includes('Claude subscription ✓') && labels().includes('OpenRouter') && !labels().includes('Other…'));
  useProvider('openrouter');
  store.saveSettings({ ...store.loadSettings(), model: 'moonshotai/kimi-k3' });
  assert.ok(labels().includes('OpenRouter ✓') && labels().includes('Other… ✓'));
  assert.match(settingsView(store.loadSettings()).text, /moonshotai\/kimi-k3/);
  process.env.ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';
  store.setKv('model:provider', '');
  assert.ok(!labels().some(l => l.startsWith('Claude subscription') || l.startsWith('OpenRouter')));
});

test('settings: other vendors get every tool description; a free model never leads to a paid one', () => {
  // Claude Code's tool lookup answers with tool_reference, which only Claude models can read.
  assert.equal(providerEnv('openrouter', 'moonshotai/kimi-k3').ENABLE_TOOL_SEARCH, 'false');
  assert.equal(providerEnv('openrouter', MODELS.opus).ENABLE_TOOL_SEARCH, undefined);
  assert.equal(providerEnv('openrouter', 'moonshotai/kimi-k3').ANTHROPIC_DEFAULT_HAIKU_MODEL, 'anthropic/claude-haiku-5.5');
  assert.equal(providerEnv('openrouter', 'a/other:free').ANTHROPIC_DEFAULT_HAIKU_MODEL, 'a/other:free');
  assert.equal(helperModel(MODELS.haiku, 'a/other:free'), 'a/other:free');
  assert.equal(helperModel(MODELS.haiku, 'moonshotai/kimi-k3'), MODELS.haiku);
});
