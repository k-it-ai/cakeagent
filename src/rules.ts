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
// Targets: "<server>" or "<server>:<tool>" for integrations (.mcp.json),
// "cakeagent:<tool>" for built-in tools (block only).

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { getKv, logAudit, setKv } from './store.js';
import { requestApproval } from './approvals.js';
import type { RunState } from './types.js';
import { toolText as text } from './types.js';

export type RuleAction = 'allow' | 'ask' | 'block';
export interface Rule { target: string; action: RuleAction }

const KEY = 'approval_rules';
export const MAX_RULES = 40;
export const TARGET_RE = /^[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_.-]{1,96})?$/;

/** Tool names that may never run without a card. Word parts, any case. */
const NEVER_ALLOW = /(^|[_.-])(pay|payment|purchase|buy|checkout|order|transfer|withdraw|trade|refund|charge|delete|remove|destroy|drop|purge|wipe|erase|trash|send|post|publish|share|invite|forward|reply|email|mail|sms|call|message|password|secret|token|credential|permission|grant|admin|role|member)(s|es)?($|[_.-])/i;

export function neverAllow(toolName: string): boolean {
  // Split camelCase so "sendMessage" is caught as "send".
  const t = toolName.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return NEVER_ALLOW.test(t);
}

export function loadRules(): Rule[] {
  try {
    const raw = JSON.parse(getKv(KEY) ?? '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is Rule => !!r && typeof r === 'object' &&
      typeof (r as Rule).target === 'string' && TARGET_RE.test((r as Rule).target) &&
      ['allow', 'ask', 'block'].includes((r as Rule).action)).slice(0, MAX_RULES);
  } catch {
    return [];
  }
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

export function rulesText(rules = loadRules()): string {
  if (!rules.length) {
    return 'No rules yet. When an integration asks for approval, tap ♾ Always or 🚫 Never on the card, or tell me ("never let Notion delete pages").';
  }
  const icon: Record<RuleAction, string> = { allow: '♾', ask: '❓', block: '🚫' };
  return ['Your approval rules (tap to remove):',
    ...rules.map(r => `${icon[r.action]} ${r.action} — ${r.target}`)].join('\n');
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
  ];
}
