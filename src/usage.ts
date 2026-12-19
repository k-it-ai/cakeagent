// Usage tracking and the usage guard.
//
// Two kinds of limits:
//  - Claude subscription: the plan's 5-hour / 7-day windows. Claude Code
//    reports their utilization in `rate_limit_event` messages.
//  - API key / OpenRouter: money. Each run reports its estimated cost; an
//    optional daily budget turns that into a percentage.
// At usageWarnPercent the owner gets a heads-up; at usagePausePercent
// background work (scheduled tasks, watchers) pauses until the window resets,
// the day ends, or the owner resumes it. Chat always keeps working.

import { getDb, getKv, setKv } from './store.js';
import type { CakeSettings } from './types.js';
import type { Provider } from './provider.js';

export type Lane = 'chat' | 'background';

export interface RateLimitInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
}

export interface UsageAlert {
  level: 'warn' | 'pause';
  percent: number;
  what: string;
  resetsAt?: number;
}

let tableReady = false;
function ensureTable(): void {
  if (tableReady) return;
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS usage_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      lane TEXT NOT NULL,
      label TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_log(ts);
  `);
  tableReady = true;
}

interface SessionTotals { cost: number; input: number; output: number }

/**
 * Record one finished run. Claude Code reports running totals for a session
 * (a resumed session starts from its saved total), so the cost of this run is
 * the difference to the last total seen for the same session.
 */
export function recordRun(opts: {
  sessionId: string;
  lane: Lane;
  label?: string;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
}): number {
  ensureTable();
  // A run that failed before the model answered reports zeros: no cost, and
  // no new baseline (the next run would count the whole session again).
  if (opts.totalCostUsd <= 0 && opts.inputTokens <= 0 && opts.outputTokens <= 0) return 0;
  const key = `usage:session:${opts.sessionId}`;
  let prev: SessionTotals = { cost: 0, input: 0, output: 0 };
  try { prev = { ...prev, ...JSON.parse(getKv(key) ?? '{}') }; } catch { /* first run */ }
  // A cleared session restarts its totals; never record a negative run.
  const reset = opts.totalCostUsd < prev.cost;
  const cost = Math.max(0, reset ? opts.totalCostUsd : opts.totalCostUsd - prev.cost);
  const input = Math.max(0, reset ? opts.inputTokens : opts.inputTokens - prev.input);
  const output = Math.max(0, reset ? opts.outputTokens : opts.outputTokens - prev.output);
  if (opts.sessionId) {
    setKv(key, JSON.stringify({ cost: opts.totalCostUsd, input: opts.inputTokens, output: opts.outputTokens, at: Date.now() }));
  }
  getDb().prepare(
    `INSERT INTO usage_log (ts, lane, label, cost_usd, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(Date.now(), opts.lane, (opts.label ?? '').slice(0, 80), cost, input, output);
  return cost;
}

function startOfToday(now = new Date()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function spendSince(sinceMs: number): { cost: number; runs: number; input: number; output: number } {
  ensureTable();
  const row = getDb().prepare(
    `SELECT COALESCE(SUM(cost_usd),0) AS cost, COUNT(*) AS runs,
            COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output
     FROM usage_log WHERE ts >= ?`,
  ).get(sinceMs) as { cost: number; runs: number; input: number; output: number };
  return row;
}

export function topLabelsSince(sinceMs: number, limit = 3): Array<{ label: string; cost: number; runs: number }> {
  ensureTable();
  return getDb().prepare(
    `SELECT COALESCE(NULLIF(label,''), lane) AS label, SUM(cost_usd) AS cost, COUNT(*) AS runs
     FROM usage_log WHERE ts >= ? GROUP BY 1 ORDER BY cost DESC, runs DESC LIMIT ?`,
  ).all(sinceMs, limit) as Array<{ label: string; cost: number; runs: number }>;
}

// Claude Code has reported utilization both as a fraction and as a percent.
export function toPercent(utilization: number | undefined): number | undefined {
  if (utilization === undefined || !Number.isFinite(utilization)) return undefined;
  return utilization <= 1 ? Math.round(utilization * 100) : Math.round(utilization);
}

const WINDOW_LABEL: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'weekly',
  seven_day_opus: 'weekly Opus',
  seven_day_sonnet: 'weekly Sonnet',
};

/** Store a subscription rate-limit update; returns an alert the first time a threshold is crossed in a window. */
export function recordRateLimit(info: RateLimitInfo, settings: CakeSettings, now = Date.now()): UsageAlert | null {
  const type = info.rateLimitType ?? 'five_hour';
  const percent = toPercent(info.utilization);
  setKv(`ratelimit:${type}`, JSON.stringify({ ...info, percent, updatedAt: now }));
  if (percent === undefined) return null;
  const level: UsageAlert['level'] | null = percent >= settings.usagePausePercent ? 'pause'
    : percent >= settings.usageWarnPercent ? 'warn' : null;
  if (!level) return null;
  const windowKey = `ratelimit:notified:${type}:${info.resetsAt ?? 'unknown'}:${level}`;
  if (getKv(windowKey)) return null;
  setKv(windowKey, String(now));
  return { level, percent, what: `${WINDOW_LABEL[type] ?? type} Claude limit`, resetsAt: info.resetsAt };
}

/** Daily-budget check after a run (API key / OpenRouter). */
export function checkBudget(settings: CakeSettings, now = new Date()): UsageAlert | null {
  if (!settings.dailyBudgetUsd) return null;
  const spent = spendSince(startOfToday(now)).cost;
  const percent = Math.round((spent / settings.dailyBudgetUsd) * 100);
  const level: UsageAlert['level'] | null = percent >= settings.usagePausePercent ? 'pause'
    : percent >= settings.usageWarnPercent ? 'warn' : null;
  if (!level) return null;
  const dayKey = `budget:notified:${startOfToday(now)}:${level}`;
  if (getKv(dayKey)) return null;
  setKv(dayKey, String(now.getTime()));
  const tomorrow = startOfToday(now) + 24 * 60 * 60_000;
  return { level, percent, what: `daily budget of $${settings.dailyBudgetUsd.toFixed(2)}`, resetsAt: Math.floor(tomorrow / 1000) };
}

// --- Background pause -------------------------------------------------------
// A pause has a reason and optionally an expiry (window reset / midnight).
// The owner's /pause has no expiry; /resume clears any pause.

export interface PauseState { reason: string; until?: number; since: number }

export function getPause(now = Date.now()): PauseState | null {
  const raw = getKv('background:pause');
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as PauseState;
    if (p.until && p.until <= now) { setKv('background:pause', ''); return null; }
    return p;
  } catch { return null; }
}

export function setPause(reason: string, untilMs?: number, now = Date.now()): void {
  setKv('background:pause', JSON.stringify({ reason, until: untilMs, since: now }));
}

export function clearPause(): void { setKv('background:pause', ''); }

function fmtReset(resetsAt?: number): string {
  if (!resetsAt) return '';
  const ms = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function alertText(a: UsageAlert): string {
  const reset = fmtReset(a.resetsAt);
  if (a.level === 'warn') {
    return `Heads-up: you've used ${a.percent}% of your ${a.what}${reset ? ` (resets at ${reset})` : ''}. ` +
      `Background tasks keep running for now. Want me to pause them?`;
  }
  return `You've reached ${a.percent}% of your ${a.what}, so I've paused background tasks` +
    `${reset ? ` until ${reset}` : ''}. Chatting with me still works. You can resume them anytime.`;
}

export function resetMs(a: UsageAlert): number | undefined {
  if (!a.resetsAt) return undefined;
  return a.resetsAt < 1e12 ? a.resetsAt * 1000 : a.resetsAt;
}

export function usageReport(provider: Provider, settings: CakeSettings, now = new Date()): string {
  const today = spendSince(startOfToday(now));
  const week = spendSince(now.getTime() - 7 * 24 * 60 * 60_000);
  const lines: string[] = ['*Usage*'];
  if (provider === 'subscription') {
    lines.push('Plan: Claude subscription');
    let any = false;
    for (const type of Object.keys(WINDOW_LABEL)) {
      const raw = getKv(`ratelimit:${type}`);
      if (!raw) continue;
      try {
        const r = JSON.parse(raw) as RateLimitInfo & { percent?: number };
        if (r.percent === undefined) continue;
        any = true;
        const reset = fmtReset(r.resetsAt);
        lines.push(`${WINDOW_LABEL[type]}: ${r.percent}%${reset ? ` (resets ${reset})` : ''}`);
      } catch { /* skip */ }
    }
    if (!any) lines.push('Limits: no warning from Claude yet (you are well within your plan).');
    lines.push(`Today: ${today.runs} runs · ~$${today.cost.toFixed(2)} at API prices (not billed)`);
  } else {
    lines.push(`Billing: ${provider === 'api' ? 'Anthropic API key' : 'OpenRouter'} (estimates)`);
    const budget = settings.dailyBudgetUsd
      ? ` of $${settings.dailyBudgetUsd.toFixed(2)} (${Math.round(today.cost / settings.dailyBudgetUsd * 100)}%)` : '';
    lines.push(`Today: $${today.cost.toFixed(2)}${budget} · ${today.runs} runs`);
    lines.push(`Last 7 days: $${week.cost.toFixed(2)} · ${week.runs} runs`);
  }
  const top = topLabelsSince(startOfToday(now));
  if (top.length) lines.push(`Biggest today: ${top.map(t => `${t.label} (${t.runs}×)`).join(', ')}`);
  const pause = getPause();
  lines.push(pause ? `Background tasks: paused — ${pause.reason}` : 'Background tasks: running');
  return lines.join('\n');
}
