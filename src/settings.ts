// /settings and /model: who answers (provider, model) and the other switches.
//
// The provider comes from the installation (.env: a Claude subscription, an
// Anthropic key or OpenRouter). With a key sent in the chat the owner can
// switch to OpenRouter and back. That costs money per use, so only their own
// tap switches; nothing here does it by itself, and without the key
// the provider of the installation answers.

import { configValue } from './secrets.js';
import { getKv, loadSettings, logAudit, newConversation, saveSettings, setKv } from './store.js';
import { cardLine, readLimited } from './security.js';
import { DEFAULT_MODEL, MODELS, OPENROUTER_SLUG_RE, detectProvider, isValidModel, providerModelId } from './provider.js';
import type { Provider } from './provider.js';
import type { Button, CakeSettings } from './types.js';

const OPENROUTER = 'https://openrouter.ai/api';
/** KV: 'openrouter' while the owner has switched to it. A restore keeps this server's choice. */
export const PROVIDER_KEY = 'model:provider';

const PROVIDER_LABEL: Record<Provider, string> = { subscription: 'Claude subscription', api: 'Anthropic API key', openrouter: 'OpenRouter' };

/** The environment a run authenticates with: .env, or OpenRouter when the owner chose it. */
export function modelEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  let chosen = false;
  try { chosen = getKv(PROVIDER_KEY) === 'openrouter'; } catch { /* store not ready */ }
  const key = chosen ? configValue('OPENROUTER_API_KEY', env) : null;
  if (!key) return env;
  return { ...env, ANTHROPIC_BASE_URL: OPENROUTER, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined };
}

export const activeProvider = (): Provider => detectProvider(modelEnv());

async function openRouter(path: string, key?: string): Promise<{ status: number; data: unknown }> {
  const res = await fetch(`${OPENROUTER}/v1/${path}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(15_000) });
  const body = await readLimited(res, 8 * 1024 * 1024);
  return { status: res.status, data: res.ok ? (JSON.parse(body.toString('utf-8')) as { data?: unknown }).data : null };
}

// --- Provider ------------------------------------------------------------------

/** Whether OpenRouter takes the stored key; throws when it cannot be asked. */
export async function openRouterKey(): Promise<'ok' | 'missing' | 'refused'> {
  const key = configValue('OPENROUTER_API_KEY');
  if (!key) return 'missing';
  const { status } = await openRouter('key', key);
  if (status === 401 || status === 403) return 'refused';
  if (status !== 200) throw new Error(`OpenRouter answered with HTTP ${status}`);
  return 'ok';
}

/** Switch; each side remembers its model. A conversation cannot move between providers, so a new one starts. */
export function useProvider(to: 'own' | 'openrouter'): void {
  const from = getKv(PROVIDER_KEY) === 'openrouter' ? 'openrouter' : 'own';
  if (from === to) return;
  const s = loadSettings();
  setKv(`model:last:${from}`, s.model);
  const last = getKv(`model:last:${to}`) || s.model;
  setKv(PROVIDER_KEY, to === 'openrouter' ? to : '');
  saveSettings({ ...s, model: isValidModel(last) && (to === 'openrouter' || !OPENROUTER_SLUG_RE.test(last)) ? last : DEFAULT_MODEL });
  newConversation();
  logAudit('provider_changed', PROVIDER_LABEL[activeProvider()]);
}

/** What OpenRouter itself counted for this key, for /usage. */
export async function openRouterSpend(): Promise<string> {
  const { data } = await openRouter('key', modelEnv().ANTHROPIC_AUTH_TOKEN);
  if (!data) return '';
  const d = data as { usage_daily?: unknown; usage_monthly?: unknown; limit_remaining?: unknown };
  const usd = (v: unknown) => (typeof v === 'number' ? `$${v.toFixed(2)}` : '?');
  return `OpenRouter counted for this key: ${usd(d.usage_daily)} today, ${usd(d.usage_monthly)} this month` +
    (typeof d.limit_remaining === 'number' ? `, ${usd(d.limit_remaining)} left of its limit` : '');
}

// --- Model ---------------------------------------------------------------------

interface Model { id: string; name: string; price: string; created: number }

/** Claude Code plans with a window of this size for a model it does not know. */
const MIN_CONTEXT = 200_000;
let list: { at: number; models: Model[] } | null = null;

/** The models on OpenRouter that can do this work: tools, text, a large window. */
export function usableModels(data: unknown): Model[] {
  if (!Array.isArray(data)) return [];
  return (data as Array<Record<string, any>>).flatMap(m => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const id = String(m.id), usd = (v: unknown) => Number(v) * 1e6;
    const [input, output] = [usd(m.pricing?.prompt), usd(m.pricing?.completion)];
    // 60: with "mdl:" it still fits a button. :batch models answer hours later.
    if (!OPENROUTER_SLUG_RE.test(id) || id.length > 60 || id.startsWith('openrouter/') || id.endsWith(':batch') ||
      !(m.context_length >= MIN_CONTEXT) || !m.supported_parameters?.includes?.('tools') ||
      !m.architecture?.output_modalities?.includes?.('text') || !(input >= 0) || !(output >= 0)) return [];
    const price = input + output === 0 ? 'free' : `$${+input.toFixed(2)} in / $${+output.toFixed(2)} out`;
    return [{ id, name: String(m.name ?? '').slice(0, 80), price, created: Number(m.created) || 0 }];
  });
}

async function models(): Promise<Model[]> {
  if (!list || Date.now() - list.at > 3600_000) {
    const { status, data } = await openRouter('models');
    const found = usableModels(data);
    if (!found.length) throw new Error(`OpenRouter's model list did not come (HTTP ${status})`);
    list = { at: Date.now(), models: found };
  }
  return list.models;
}

/** Why this OpenRouter model cannot be used, or null. */
export async function modelProblem(id: string): Promise<string | null> {
  if (activeProvider() !== 'openrouter') return 'An id like vendor/model needs OpenRouter: the owner switches to it in /settings.';
  return (await models()).some(m => m.id === id) ? null
    : `OpenRouter has no model "${id}" that can use tools and holds ${MIN_CONTEXT / 1000}k tokens. The owner finds one with /model and a word, e.g. /model gemini.`;
}

/** Another vendor's model cannot read what this one thought, so a new conversation starts. */
export function modelChanged(from: string, to: string): boolean {
  const vendor = (m: string) => (OPENROUTER_SLUG_RE.test(m) && !m.startsWith('anthropic/') ? m : 'claude');
  if (vendor(from) === vendor(to)) return false;
  newConversation();
  return true;
}

function choose(model: string): string {
  const s = loadSettings();
  saveSettings({ ...s, model });
  logAudit('settings_updated', `model=${model}`);
  const fresh = modelChanged(s.model, model) ? ' A new conversation starts; my memory stays.' : '';
  if (!OPENROUTER_SLUG_RE.test(model) || model.startsWith('anthropic/')) return `Model: \`${model}\`.${fresh}`;
  return `Model: \`${model}\`.${fresh}\nI am built for Claude: other models can be clumsier with my tools. /settings brings Claude back.` +
    (model.endsWith(':free') ? '\nFree models have a daily limit, and whoever runs them may keep what you send, your mail included (openrouter.ai/settings/privacy).'
      : '\nSmall jobs such as sorting mail stay with Claude Haiku, which costs little.');
}

interface View { text: string; buttons: Button[][] }

/** "/model", "/model opus", "/model gemini", "/model vendor/name". */
export async function modelCommand(arg: string): Promise<View> {
  const say = (text: string): View => ({ text, buttons: [] });
  const query = arg.trim().toLowerCase();
  const provider = activeProvider();
  if (!query) {
    return say(`Model: \`${providerModelId(loadSettings().model, provider)}\` through ${PROVIDER_LABEL[provider]}.\n` +
      '`/model haiku`, `/model sonnet` or `/model opus` changes it.\n' + (provider === 'openrouter'
      ? 'Any other: `/model` and a word, e.g. `/model gemini` or `/model free`. I show what fits, with prices.'
      : 'Models of other companies come through OpenRouter: tap it in /settings.'));
  }
  if (query in MODELS) return say(choose(MODELS[query as keyof typeof MODELS]));
  if (provider !== 'openrouter') return say('Your Claude access has `haiku`, `sonnet` and `opus`. Other models come through OpenRouter: tap it in /settings.');
  try {
    const all = await models();
    const exact = all.find(m => m.id === query);
    if (exact) return say(choose(exact.id));
    const words = query.split(/\s+/);
    const hits = all.filter(m => words.every(w => `${m.id} ${m.name}`.toLowerCase().includes(w))).sort((a, b) => b.created - a.created);
    if (!hits.length) return say('No model with that name can use tools and holds enough text. Try one word, e.g. `/model gemini`.');
    const shown = hits.slice(0, 8);
    return {
      text: `*Models*, newest first${hits.length > shown.length ? ` (${shown.length} of ${hits.length}: add a word to narrow it down)` : ''}. Prices per million tokens; an answer reads about 30,000 or more.\n` +
        shown.map(m => `• ${cardLine(m.id)}: ${m.price}`).join('\n'),
      buttons: shown.map(m => [{ text: m.id, data: `mdl:${m.id}` }]),
    };
  } catch (err) {
    return say(`I could not ask OpenRouter for its models (${(err as Error).message.slice(0, 100)}). Try again in a minute.`);
  }
}

// --- The menu --------------------------------------------------------------------

export function settingsView(s: CakeSettings): View {
  const on = (active: boolean, text: string, data: string): Button => ({ text: active ? `${text} ✓` : text, data });
  const own = detectProvider(), provider = activeProvider();
  const model = (name: keyof typeof MODELS, label: string) => on(s.model === MODELS[name], label, `model:${MODELS[name]}`);
  const think = (level: string, label: string) => on(s.thinkingLevel === level, label, `thinking:${level}`);
  return {
    text: `⚙️ *Settings*\nThrough: ${PROVIDER_LABEL[provider]}\nModel: \`${providerModelId(s.model, provider)}\`\nThinking: \`${s.thinkingLevel}\``,
    buttons: [
      ...(own === 'openrouter' ? [] : [[
        on(provider === own, PROVIDER_LABEL[own], 'provider:own'), on(provider === 'openrouter', 'OpenRouter', 'provider:openrouter'),
      ]]),
      [model('haiku', 'Haiku'), model('sonnet', 'Sonnet'), model('opus', 'Opus'),
        ...(provider === 'openrouter' ? [on(OPENROUTER_SLUG_RE.test(s.model), 'Other…', 'model:other')] : [])],
      [think('off', 'Think: Off'), think('low', 'Low'), think('medium', 'Med'), think('high', 'High')],
      [on(s.voiceReceive, 'Voice In', 'voiceReceive:toggle'), on(s.voiceSend, 'Voice Out', 'voiceSend:toggle')],
      [on(!!s.morningCheckinCron, 'Morning Brief', 'morningCheckin:toggle'), on(!!s.eveningNoteCron, 'Evening Note', 'eveningNote:toggle')],
    ],
  };
}
