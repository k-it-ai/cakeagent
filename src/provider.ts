// Which backend the agent talks to, and the model ids that backend expects.
//
// Settings always store a canonical Claude id ("claude-sonnet-5-6"). The
// OpenRouter backend expects "anthropic/claude-sonnet-5.6"; providerModelId()
// translates so switching backends never invalidates settings.

export type Provider = 'subscription' | 'api' | 'openrouter';

export const MODELS = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-6',
  opus: 'claude-opus-5-6',
} as const;

export const DEFAULT_MODEL = MODELS.sonnet;
export const FAST_MODEL = MODELS.haiku;

export const VALID_MODELS = new Set<string>(Object.values(MODELS));

/** A Claude id saved by an earlier version → today's model of that family. */
export function currentModel(model: string): string {
  const family = /^claude-(haiku|sonnet|opus)-/.exec(model)?.[1] as keyof typeof MODELS | undefined;
  return family ? MODELS[family] : model;
}

// An OpenRouter slug such as "openai/gpt-6-luna". Only used when the backend
// is OpenRouter. Claude Code is made for Claude models; the owner is told so
// when they choose another one (settings.ts).
export const OPENROUTER_SLUG_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9.:_-]{0,80}$/;

export function isValidModel(model: string): boolean {
  return VALID_MODELS.has(model) || OPENROUTER_SLUG_RE.test(model);
}

export function detectProvider(env: NodeJS.ProcessEnv = process.env): Provider {
  const base = env.ANTHROPIC_BASE_URL ?? '';
  if (/^https:\/\/openrouter\.ai(\/|$)/.test(base)) return 'openrouter';
  if (env.ANTHROPIC_API_KEY) return 'api';
  return 'subscription';
}

/** Model id in the form the active backend expects. */
export function providerModelId(model: string, provider: Provider): string {
  if (provider !== 'openrouter') {
    return OPENROUTER_SLUG_RE.test(model) ? DEFAULT_MODEL : model;
  }
  if (OPENROUTER_SLUG_RE.test(model)) return model;
  const m = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(model);
  return m ? `anthropic/claude-${m[1]}-${m[2]}.${m[3]}` : `anthropic/${model}`;
}

/** Small jobs run on `wanted`, except when the owner chose a free model: then nothing may cost money. */
export function helperModel(wanted: string, chosen: string): string {
  return chosen.endsWith(':free') ? chosen : wanted;
}

/**
 * Extra environment for the Claude Code process. Claude Code picks its own
 * small model for auxiliary calls (titles, summaries); on OpenRouter those
 * must also be OpenRouter slugs or the calls fail.
 */
export function providerEnv(provider: Provider, model: string = DEFAULT_MODEL): Record<string, string> {
  if (provider !== 'openrouter') return {};
  return {
    // Tools looked up when needed (tool_reference) reach Claude models only:
    // any other gets all descriptions in each request, or it cannot call them.
    ...(providerModelId(model, provider).startsWith('anthropic/') ? {} : { ENABLE_TOOL_SEARCH: 'false' }),
    ANTHROPIC_DEFAULT_HAIKU_MODEL: providerModelId(helperModel(FAST_MODEL, model), provider),
    ANTHROPIC_DEFAULT_SONNET_MODEL: providerModelId(MODELS.sonnet, provider),
    ANTHROPIC_DEFAULT_OPUS_MODEL: providerModelId(MODELS.opus, provider),
    // OpenRouter holds back credit for the whole max_tokens of every request
    // in flight (Claude Code asks for up to 128k), so a modest balance refused
    // short answers. 32k still fits any single answer we produce.
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS || '32000',
  };
}
