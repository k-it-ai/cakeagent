// Approval cards: the agent asks, the owner taps Approve or Reject in Telegram.
//
// Used by the PreToolUse hook (admin commands, external integrations, anything
// after the run read outside content) and by tools that act in the owner's
// name (send mail, place a call, upload a file). A request that is not
// answered in time counts as rejected. /stop rejects everything pending.

import { randomBytes } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { logAudit } from './store.js';
import { log } from './logger.js';
import type { Button, RunState } from './types.js';
import { MAX_CARD_TEXT, waitForOwner, toolText, type ToolText } from './types.js';
import { cardLine, literal } from './security.js';

export type Decision = 'approved' | 'rejected' | 'timeout';

export interface ApprovalRequest {
  /** One line: what will happen ("Send email to anna@example.com"). */
  title: string;
  /** The exact content: command, recipient + body, phone number + goal. */
  detail?: string;
  /** Why it needs approval (shown in small print). */
  reason?: string;
}

export interface ApprovalNotifier {
  send(text: string, buttons: Button[][]): Promise<number>;
  edit(messageId: number, text: string): Promise<void>;
}

interface Pending {
  resolve: (d: Decision) => void;
  messageId: number;
  title: string;
  timer: NodeJS.Timeout;
  rule?: RuleButtons;
}

/** Extra buttons that also save a rule (see rules.ts): ♾ Always / 🚫 Never. */
export interface RuleButtons {
  // Both return why the rule was not saved, or null.
  /** Shown only when this call may be allowed for good. */
  always?: () => string | null;
  never: () => string | null;
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000;
/** The owner sees all they approve: a longer detail is refused, not cut. */
export const MAX_CARD_DETAIL = 3000;

let notifier: ApprovalNotifier | null = null;
const pending = new Map<string, Pending>();

export function initApprovals(n: ApprovalNotifier | null): void { notifier = n; }

function card(req: ApprovalRequest, label?: string): string {
  const who = label && label !== 'chat' ? ` (${cardLine(label)})` : '';
  const lines = [`🔐 *Approval needed*${who}`, cardLine(req.title)];
  if (req.detail) lines.push(literal(req.detail));
  if (req.reason) lines.push(`*${cardLine(req.reason)}*`);
  return lines.join('\n');
}

/**
 * Actions that outlive the run (schedules, settings, deletions…): after the
 * run read outside content, the owner decides on a card. True = go ahead.
 */
export async function ownerOkIfTainted(state: RunState, title: string, detail: string): Promise<boolean> {
  if (!state.tainted) return true;
  return await requestApproval({ title, detail, reason: `Requested after reading ${state.tainted}.` }, state) === 'approved';
}

/** ownerOkIfTainted for a tool: null when it may go on, else the result to return. */
export async function confirmTainted(state: RunState, title: string, detail: string,
  refused = 'Not done: the owner did not approve.'): Promise<ToolText | null> {
  return await ownerOkIfTainted(state, title, detail) ? null : toolText(refused);
}

export async function requestApproval(
  req: ApprovalRequest,
  state?: RunState,
  timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  rule?: RuleButtons,
): Promise<Decision> {
  if (!notifier) {
    logAudit('approval_unavailable', req.title.slice(0, 200));
    return 'rejected';
  }
  const cardText = card(req, state?.label);
  if ((req.detail ?? '').length > MAX_CARD_DETAIL || cardText.length > MAX_CARD_TEXT) {
    logAudit('approval_too_long', `${cardText.length} ${req.title.slice(0, 200)}`);
    await notifier.send(`🔐 Refused without asking: "${cardLine(req.title).slice(0, 300)}" was too long to show you in full (${(req.detail ?? '').length} characters).`, [])
      .catch(() => {});
    return 'rejected';
  }
  const id = randomBytes(6).toString('hex');
  logAudit('approval_requested', `${id} ${req.title.slice(0, 200)}`);
  let messageId: number;
  try {
    const rows = [[
      { text: '✅ Approve', data: `ap:${id}:y` },
      { text: '❌ Reject', data: `ap:${id}:n` },
    ]];
    if (rule) {
      rows.push([
        ...(rule.always ? [{ text: '♾ Always', data: `ap:${id}:a` }] : []),
        { text: '🚫 Never', data: `ap:${id}:b` },
      ]);
    }
    messageId = await notifier.send(cardText, rows);
  } catch (err) {
    log.error({ context: 'approvals', err: (err as Error).message }, 'Could not send approval card');
    return 'rejected';
  }

  const decision = await waitForOwner(state, new Promise<Decision>(resolve => {
    const timer = setTimeout(() => settle(id, 'timeout'), timeoutMs);
    pending.set(id, { resolve, messageId, title: cardLine(req.title), timer, rule });
  }), () => settle(id, 'rejected'));
  logAudit(`approval_${decision}`, `${id} ${req.title.slice(0, 200)}`);
  return decision;
}

function settle(id: string, decision: Decision, saved?: 'always' | 'never'): boolean {
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  clearTimeout(p.timer);
  let mark = decision === 'approved' ? '✅ Approved' : decision === 'rejected' ? '❌ Rejected' : '⌛ Expired';
  try {
    if (saved === 'always' && p.rule?.always) {
      const err = p.rule.always();
      mark = err ? `✅ Approved once (rule not saved: ${err})` : '♾ Approved, from now on without asking';
    }
    if (saved === 'never' && p.rule) {
      const err = p.rule.never();
      mark = err ? `❌ Rejected (rule not saved: ${err})` : '🚫 Rejected, from now on blocked';
    }
  } catch (err) {
    log.error({ context: 'approvals', err: (err as Error).message }, 'Could not save the rule');
  }
  notifier?.edit(p.messageId, `${mark}: ${p.title}`).catch(() => {});
  p.resolve(decision);
  return true;
}

/** Handle a button press. Returns false when the request is no longer open. */
export function resolveApproval(data: string): boolean {
  const m = /^ap:([0-9a-f]{12}):([ynab])$/.exec(data);
  if (!m) return false;
  const k = m[2];
  // "Always" only where the card offered it; anything else counts as Approve.
  if (k === 'a' && !pending.get(m[1]!)?.rule?.always) return settle(m[1]!, 'approved');
  return settle(m[1]!, k === 'y' || k === 'a' ? 'approved' : 'rejected', k === 'a' ? 'always' : k === 'b' ? 'never' : undefined);
}

/** /stop and shutdown: reject everything that is still waiting. */
export function rejectAllApprovals(): number {
  let n = 0;
  for (const id of [...pending.keys()]) if (settle(id, 'rejected')) n++;
  return n;
}

// --- Agent tool -----------------------------------------------------------------


/** ask_owner: the agent asks for a final OK (booking, order, sign-up, sending). */
export function approvalTools(state: RunState): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    tool(
      'ask_owner',
      'Ask the owner to approve a step before you take it: confirming a booking or order, signing up, submitting a form, contacting someone. ' +
      'Shows Approve/Reject buttons and waits (up to 10 minutes). Put the exact details (price, date, recipient) in detail.',
      {
        title: z.string().min(3).max(200).describe('What you are about to do'),
        detail: z.string().max(2500).optional().describe('Exact details the owner should check'),
      },
      async (a) => {
        const d = await requestApproval({ title: a.title, detail: a.detail }, state);
        const msg = d === 'approved' ? 'Approved — go ahead.' : d === 'rejected' ? 'Rejected — do not do it.' : 'No answer — do not do it; tell the owner it is waiting for them.';
        return toolText(msg);
      },
    ),
  ];
}
