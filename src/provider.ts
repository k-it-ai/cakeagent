// Which backend the agent talks to, and the model ids that backend expects.
//
// Settings always store a canonical Claude id ("claude-sonnet-5-5"). The
// OpenRouter backend expects "anthropic/claude-sonnet-5.5"; providerModelId()
// translates so switching backends never invalidates settings.

export type Provider = 'subscription' | 'api' | 'openrouter';

export const MODELS = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
} as const;

export const DEFAULT_MODEL = MODELS.sonnet;
export const FAST_MODEL = MODELS.haiku;

export const VALID_MODELS = new Set<string>(Object.values(MODELS));

// Settings written by earlier versions name models that are no longer offered.
export const LEGACY_MODEL_MAP: Record<string, string> = {
  'claude-haiku-4-5-20251001': MODELS.haiku,
  'claude-haiku-4-5': MODELS.haiku,
  'claude-sonnet-4-6': MODELS.sonnet,
  'claude-sonnet-4-5': MODELS.sonnet,
  'claude-opus-4-6': MODELS.opus,
  'claude-opus-4-5': MODELS.opus,
};

// An OpenRouter slug such as "openai/gpt-6-luna". Only accepted when the
// backend is OpenRouter; Claude Code itself is only guaranteed to work with
// Claude models, so other slugs are an advanced, unsupported choice.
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

export function providerLabel(p: Provider): string {
  return p === 'subscription' ? 'Claude subscription' : p === 'api' ? 'Anthropic API key' : 'OpenRouter';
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

/**
 * Extra environment for the Claude Code process. Claude Code picks its own
 * small model for auxiliary calls (titles, summaries); on OpenRouter those
 * must also be OpenRouter slugs or the calls fail.
 */
export function providerEnv(provider: Provider): Record<string, string> {
  if (provider !== 'openrouter') return {};
  return {
    ANTHROPIC_DEFAULT_HAIKU_MODEL: providerModelId(MODELS.haiku, provider),
    ANTHROPIC_DEFAULT_SONNET_MODEL: providerModelId(MODELS.sonnet, provider),
    ANTHROPIC_DEFAULT_OPUS_MODEL: providerModelId(MODELS.opus, provider),
  };
}
