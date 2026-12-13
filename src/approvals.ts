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
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000;

let notifier: ApprovalNotifier | null = null;
const pending = new Map<string, Pending>();

export function initApprovals(n: ApprovalNotifier | null): void { notifier = n; }

export function pendingApprovalCount(): number { return pending.size; }

function card(req: ApprovalRequest, label?: string): string {
  const who = label && label !== 'chat' ? ` (${label})` : '';
  const lines = [`🔐 *Approval needed*${who}`, req.title];
  if (req.detail) lines.push('```\n' + req.detail.slice(0, 2500) + '\n```');
  if (req.reason) lines.push(`_${req.reason}_`);
  return lines.join('\n');
}

export async function requestApproval(
  req: ApprovalRequest,
  state?: RunState,
  timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
): Promise<Decision> {
  if (!notifier) {
    logAudit('approval_unavailable', req.title.slice(0, 200));
    return 'rejected';
  }
  const id = randomBytes(6).toString('hex');
  logAudit('approval_requested', `${id} ${req.title.slice(0, 200)}`);
  const started = Date.now();
  let messageId: number;
  try {
    messageId = await notifier.send(card(req, state?.label), [[
      { text: '✅ Approve', data: `ap:${id}:y` },
      { text: '❌ Reject', data: `ap:${id}:n` },
    ]]);
  } catch (err) {
    log.error({ context: 'approvals', err: (err as Error).message }, 'Could not send approval card');
    return 'rejected';
  }

  const decision = await new Promise<Decision>(resolve => {
    const timer = setTimeout(() => settle(id, 'timeout'), timeoutMs);
    pending.set(id, { resolve, messageId, title: req.title, timer });
  });
  if (state) state.approvalWaitMs += Date.now() - started;
  logAudit(`approval_${decision}`, `${id} ${req.title.slice(0, 200)}`);
  return decision;
}

function settle(id: string, decision: Decision): boolean {
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  clearTimeout(p.timer);
  const mark = decision === 'approved' ? '✅ Approved' : decision === 'rejected' ? '❌ Rejected' : '⌛ Expired';
  notifier?.edit(p.messageId, `${mark}: ${p.title}`).catch(() => {});
  p.resolve(decision);
  return true;
}

/** Handle a button press. Returns false when the request is no longer open. */
export function resolveApproval(data: string): boolean {
  const m = /^ap:([0-9a-f]{12}):([yn])$/.exec(data);
  if (!m) return false;
  return settle(m[1]!, m[2] === 'y' ? 'approved' : 'rejected');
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
        if (state.currentGroupFolder !== 'main') return { content: [{ type: 'text' as const, text: 'Only available in the main chat.' }] };
        const d = await requestApproval({ title: a.title, detail: a.detail }, state);
        const msg = d === 'approved' ? 'Approved — go ahead.' : d === 'rejected' ? 'Rejected — do not do it.' : 'No answer — do not do it; tell the owner it is waiting for them.';
        return { content: [{ type: 'text' as const, text: msg }] };
      },
    ),
  ];
}
