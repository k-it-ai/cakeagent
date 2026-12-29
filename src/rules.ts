// The owner's approval rules: per tool, "allow" (no card), "ask" (always a
// card, even for reads) or "block" (refused without asking).
//
// Who can set what:
//  - Tightening (ask, block) is always safe: the agent may set it directly.
//  - "allow" comes only from the owner: the "Always" button on a card, or an
//    approval card the agent has to raise for it (set_rule).
//  - The never-list can not be allowed at all: actions that pay, delete,
//    send or share something, or touch permissions keep asking. Built-in
//    actions in the owner's name (mail, calls, root jobs, restore, secrets,
//    admin commands) do not use rules: they always ask.
//
// Standing permissions are the one exception, for three of the bot's own
// actions and one person each: accept invitations from them, put their
// bookings into the calendar, send them mail. Only a card creates one; each
// has a daily limit, the sender of the mail must be verified, and mail goes
// out without a tap only from a run that read nothing from outside.
//
// Targets: "<server>" or "<server>:<tool>" for integrations (.mcp.json),
// "cakeagent:<tool>" for built-in tools (block only).

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { checkRateLimit, getKvJson, logAudit, setKv } from './store.js';
import { requestApproval } from './approvals.js';
import { learnSenderMark, normSender } from './routines.js';
import type { RunState } from './types.js';
import { toolText as text } from './types.js';

type RuleAction = 'allow' | 'ask' | 'block';
interface Rule { target: string; action: RuleAction }

const KEY = 'approval_rules';
export const MAX_RULES = 40;
const TARGET_RE = /^[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_.-]{1,96})?$/;

/** Tool names that may never run without a card. Word parts, any case. */
const NEVER_ALLOW = /(^|[_.-])(pay|payment|purchase|buy|checkout|order|transfer|withdraw|trade|refund|charge|delete|remove|destroy|drop|purge|wipe|erase|trash|send|post|publish|share|invite|forward|reply|email|mail|sms|call|message|password|secret|token|credential|permission|grant|admin|role|member)(s|es)?($|[_.-])/i;

export function neverAllow(toolName: string): boolean {
  // Split camelCase so "sendMessage" is caught as "send".
  const t = toolName.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return NEVER_ALLOW.test(t);
}

export function loadRules(): Rule[] {
  const raw = getKvJson<unknown>(KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is Rule => !!r && typeof r === 'object' &&
    typeof (r as Rule).target === 'string' && TARGET_RE.test((r as Rule).target) &&
    ['allow', 'ask', 'block'].includes((r as Rule).action)).slice(0, MAX_RULES);
}

function saveRules(rules: Rule[]): void {
  setKv(KEY, JSON.stringify(rules));
}

/** Why a rule can not be saved, or null. */
export function ruleProblem(target: string, action: RuleAction): string | null {
  if (!TARGET_RE.test(target)) return 'Target must be "<integration>" or "<integration>:<tool>".';
  const [server, toolName] = target.split(':');
  if (server === 'cakeagent' && action !== 'block') return 'Built-in tools can only be blocked; their own checks stay.';
  if (server === 'cakeagent' && !toolName) return 'Name the built-in tool to block (cakeagent:<tool>).';
  if (action === 'allow' && !toolName) return 'Allow one tool at a time ("<integration>:<tool>"), not a whole integration.';
  if (action === 'allow' && neverAllow(toolName!)) return `"${toolName}" pays, deletes, sends, shares or changes permissions: it always asks.`;
  return null;
}

/** Save or replace a rule. Returns an error text or null. */
export function setRule(target: string, action: RuleAction): string | null {
  const problem = ruleProblem(target, action);
  if (problem) return problem;
  const rules = loadRules().filter(r => r.target !== target);
  if (rules.length >= MAX_RULES) return `At most ${MAX_RULES} rules. Remove one first (/rules).`;
  rules.push({ target, action });
  saveRules(rules);
  logAudit('rule_set', `${target}=${action}`);
  return null;
}

export function removeRule(target: string): boolean {
  const rules = loadRules();
  const next = rules.filter(r => r.target !== target);
  if (next.length === rules.length) return false;
  saveRules(next);
  logAudit('rule_removed', target);
  return true;
}

/**
 * An "always allow" was given to the integration behind this name: once that
 * is removed or replaced, whatever comes next under the name asks again.
 */
export function dropAllowRules(server: string): void {
  const rules = loadRules();
  const next = rules.filter(r => r.action !== 'allow' || r.target.split(':')[0]!.toLowerCase() !== server.toLowerCase());
  if (next.length === rules.length) return;
  saveRules(next);
  logAudit('rule_removed', `${server}: allow rules (integration changed)`);
}

/**
 * The rule for one call: tool-specific wins over integration-wide; between
 * two that match equally, the stricter one wins. An "allow" for a
 * never-list or built-in tool is ignored, however it got into the store.
 */
export function ruleFor(server: string, toolName: string, rules = loadRules()): RuleAction | null {
  const order: Record<RuleAction, number> = { block: 3, ask: 2, allow: 1 };
  const pick = (target: string) => rules.filter(r => r.target === target)
    .sort((a, b) => order[b.action] - order[a.action])[0]?.action ?? null;
  let a: RuleAction | null = pick(`${server}:${toolName}`) ?? pick(server);
  if (a === 'allow' && (server === 'cakeagent' || neverAllow(toolName))) a = null;
  return a;
}

// --- Standing permissions -----------------------------------------------------------

const STANDING_KEY = 'standing_permissions';
const STANDING = {
  accept_invites: 'accept invitations from',
  add_bookings: 'add bookings to the calendar from',
  send_mail: 'send mail without asking to',
};
type StandingKind = keyof typeof STANDING;
export interface Standing { kind: StandingKind; who: string; perDay: number }

export const loadStanding = (): Standing[] => (getKvJson<Standing[]>(STANDING_KEY) ?? []).filter(s => s.kind in STANDING);
export const standingText = (s: Standing) => `${STANDING[s.kind]} ${s.who} (at most ${s.perDay} a day)`;

export function addStanding(s: Standing): void {
  setKv(STANDING_KEY, JSON.stringify([...loadStanding().filter(x => x.kind !== s.kind || x.who !== s.who), s]));
  logAudit('standing_added', standingText(s));
}

export function removeStanding(kind: string, who: string): boolean {
  const all = loadStanding(), next = all.filter(s => s.kind !== kind || s.who !== who);
  if (next.length === all.length) return false;
  setKv(STANDING_KEY, JSON.stringify(next));
  logAudit('standing_removed', `${kind} ${who}`);
  return true;
}

/** May this happen without a tap? Counts toward the day's limit when it may. */
export function useStanding(kind: StandingKind, address: string): boolean {
  const a = address.toLowerCase();
  const s = loadStanding().find(x => x.kind === kind && (x.who === a || (x.who.startsWith('@') && a.endsWith(x.who))));
  if (!s || !checkRateLimit(`standing:${s.kind}:${s.who}`, s.perDay, 86_400_000)) return false;
  logAudit('standing_used', `${kind} ${a}`);
  return true;
}

/** Everything /rules shows, each with what removes it. */
export function ruleEntries(): Array<{ label: string; target: string; remove(): void }> {
  return [
    ...loadRules().map(r => ({ label: `${r.action} ${r.target}`, target: r.target, remove: () => { removeRule(r.target); } })),
    ...loadStanding().map(s => ({ label: standingText(s), target: `${s.kind} ${s.who}`, remove: () => { removeStanding(s.kind, s.who); } })),
  ];
}

export function rulesText(rules = loadRules(), standing = loadStanding()): string {
  if (!rules.length && !standing.length) {
    return 'No rules yet. When an integration asks for approval, tap ♾ Always or 🚫 Never on the card, or tell me ("never let Notion delete pages").';
  }
  const icon: Record<RuleAction, string> = { allow: '♾', ask: '❓', block: '🚫' };
  return ['Your approval rules (tap to remove):',
    ...rules.map(r => `${icon[r.action]} ${r.action} — ${r.target}`),
    ...standing.map(s => `🤝 ${standingText(s)}`)].join('\n');
}

// --- Agent tool -------------------------------------------------------------------

export function ruleTools(state: RunState): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    tool(
      'set_rule',
      'Save one of the owner\'s approval rules for a tool. target: "<integration>:<tool>" or "<integration>" (from .mcp.json), ' +
      'or "cakeagent:<tool>" to block a built-in tool. action: block (refuse without asking), ask (always ask, even reads), ' +
      'allow (no approval card; asks the owner to confirm first; never for paying, deleting, sending, sharing or permissions), ' +
      'remove (delete the rule). Only when the owner asks for it in their own words.',
      {
        target: z.string().regex(TARGET_RE),
        action: z.enum(['allow', 'ask', 'block', 'remove']),
      },
      async (a) => {
        if (a.action === 'remove') {
          // Removing an allow tightens; removing a block/ask loosens, so it needs the owner.
          const cur = loadRules().find(r => r.target === a.target);
          if (!cur) return text('There is no rule for that.');
          if (cur.action !== 'allow') {
            const d = await requestApproval({ title: `Remove rule: ${cur.action} ${a.target}`, reason: 'Loosens an approval rule.' }, state);
            if (d !== 'approved') return text('Not removed: the owner did not confirm.');
          }
          removeRule(a.target);
          return text('Rule removed.');
        }
        const problem = ruleProblem(a.target, a.action);
        if (problem) return text(problem);
        if (a.action === 'allow') {
          const d = await requestApproval({
            title: `Always allow ${a.target.replace(':', ': ')} without asking`,
            reason: 'From now on this tool runs without an approval card. /rules lists and removes rules.',
          }, state);
          if (d !== 'approved') return text('Not saved: the owner did not confirm.');
        } else if (a.action === 'ask' && loadRules().find(r => r.target === a.target)?.action === 'block') {
          // Replacing a block with ask loosens it, like removing it.
          const d = await requestApproval({ title: `Change rule: block → ask for ${a.target}`, reason: 'Loosens an approval rule.' }, state);
          if (d !== 'approved') return text('Not changed: the owner did not confirm.');
        }
        const err = setRule(a.target, a.action);
        return text(err ?? `Saved: ${a.action} ${a.target}.`);
      },
    ),
    tool(
      'standing_permission',
      'Let the assistant do one thing for one person without asking each time, when the owner says so ("always accept invitations from Anna"). ' +
      'kind: accept_invites (only when the owner is free then), add_bookings (also a whole domain such as @airline.com), send_mail (not in a task that read outside content; that still shows a draft card). ' +
      'op add (the owner confirms on a card), list, remove.',
      {
        op: z.enum(['add', 'list', 'remove']),
        kind: z.enum(Object.keys(STANDING) as [StandingKind, ...StandingKind[]]).optional(),
        who: z.string().max(120).optional().describe('anna@example.com'),
        perDay: z.number().int().min(1).max(20).optional().describe('Limit per day, default 3'),
      },
      async (a) => {
        if (a.op === 'list') { const all = loadStanding(); return text(all.length ? all.map(standingText).join('\n') : 'No standing permissions.'); }
        const who = a.who ? normSender(a.who) : null;
        if (!a.kind || !who) return text('Need kind and who (an address such as anna@example.com).');
        // Taking one back only tightens.
        if (a.op === 'remove') return text(removeStanding(a.kind, who) ? 'Removed. I ask again from now on.' : 'There is no such permission.');
        if (who.startsWith('@') && a.kind !== 'add_bookings') return text('This one is for one address, not a whole domain.');
        if (loadStanding().length >= 20) return text('At most 20 standing permissions. Remove one first (/rules).');
        if (a.kind !== 'send_mail') { const problem = await learnSenderMark(); if (problem) return text(problem); }
        const s: Standing = { kind: a.kind, who, perDay: a.perDay ?? 3 };
        const d = await requestApproval({ title: '🤝 Standing permission', detail: `From now on, without asking you:\n${standingText(s)}`, reason: 'You see each time what I did. /rules takes it back.' }, state);
        if (d !== 'approved') return text('Not saved: the owner did not confirm.');
        addStanding(s);
        return text(`Saved: ${standingText(s)}.`);
      },
    ),
  ];
}
