// What needs the owner's approval before it runs.
//
// The rules are deliberately few and predictable:
//  1. Every admin (sudo) command.
//  2. External integrations (MCP servers the owner installed): reading is
//     free, anything that changes something (send, create, delete, …) asks.
//  3. Taint: once a run has read outside content (web pages, search results,
//     mail, calendar invites, the browser, external integrations), every shell
//     command except simple read-only ones asks. Injected text can suggest an
//     action, but it cannot carry it out alone.
// Tools that act in the owner's name (send_mail, place_call, …) ask inside
// the tool, where they can show the exact content.

import { normalizeCommand } from './hooks.js';
import type { ApprovalRequest } from './approvals.js';
import type { RunState } from './types.js';

// Case-sensitive on purpose: with /i, [A-Z] would also match lowercase and
// "getaway_send" would pass as a read. The first letter is lowercased before
// the test, so "GetIssue" still counts.
const READ_ONLY_VERB = /^(get|list|search|read|find|fetch|query|describe|show|lookup|check|count|view|download|export)(_|-|[A-Z]|$)/;

/** Sender name of stored call results; recording transcripts start with RECORDING_MARK. */
export const CALL_SENDER = 'Phone call';
export const RECORDING_MARK = '[Meeting recording';

/** A stored chat message that holds other people's words (a call result or a recording transcript). */
export function storedMessageTaint(m: { sender_name?: string | null; content?: string | null }): string | null {
  if (m.sender_name === CALL_SENDER) return 'a phone call transcript';
  if (m.content?.startsWith(RECORDING_MARK)) return 'a meeting recording';
  return null;
}

/** Tools whose results are untrusted outside content. */
export function taintSource(toolName: string): string | null {
  if (toolName === 'WebFetch' || toolName === 'WebSearch') return 'the web';
  if (toolName === 'mcp__cakeagent__web_fetch') return 'the web';
  if (toolName === 'mcp__cakeagent__search_mcp_registry') return 'the web';
  if (/^mcp__cakeagent__(read_mail|search_mail|list_mail|save_mail_attachment|watch_digest|calendar_list|browse)$/.test(toolName)) return 'mail, calendar or the browser';
  if (toolName === 'mcp__cakeagent__list_calls') return 'a phone call transcript';
  // Stored text that came from outside: scanned documents (also mailed
  // invoices filed without a run), receipts, tasks a routine added, drive files.
  if (/^mcp__cakeagent__(scan_document|list_receipts|find_subscriptions|task_list|drive_list|drive_download)$/.test(toolName)) return 'a stored document or list';
  if (toolName.startsWith('mcp__') && !toolName.startsWith('mcp__cakeagent__')) return 'an external integration';
  return null;
}

/**
 * A name for an external MCP server. Its tools are called mcp__<name>__<tool>,
 * so a name starting with "cakeagent" (cakeagent_x gives mcp__cakeagent___…)
 * would pass as one of our own tools, and "__" would split wrongly.
 */
export function isValidMcpServerName(name: string): boolean {
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,62}[a-zA-Z0-9])?$/.test(name) &&
    !name.includes('__') && !/^cakeagent/i.test(name) && !/^(?:prototype|constructor)$/i.test(name);
}

export function isExternalMcpTool(toolName: string): boolean {
  return toolName.startsWith('mcp__') && !toolName.startsWith('mcp__cakeagent__');
}

// No sort/uniq: `sort --compress-program=sh` runs a program, `sort -o` and
// `uniq IN OUT` write files.
const SIMPLE_READ_COMMAND = /^(ls|cat|head|tail|wc|grep|find|echo|date|pwd|df|du|free|uptime|whoami|stat|file|jq|which)(\s|$)/;
const SHELL_META = /[|;&`<>$()]/;
// find options that run programs or write files; file -C writes a magic file.
const RUNS_OR_WRITES = /\s-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b|^file\b.*\s-[a-zA-Z]*C/;

export function isSimpleReadCommand(command: string): boolean {
  // A line break separates commands in bash; the normalizer folds it away.
  if (/[\r\n]/.test(command)) return false;
  const c = normalizeCommand(command);
  return SIMPLE_READ_COMMAND.test(c) && !SHELL_META.test(c) && !RUNS_OR_WRITES.test(c);
}

export function usesSudo(command: string): boolean {
  // By basename too: /usr/bin/sudo and /usr/bi?/sudo are the same program.
  return /(^|[\s;&|(`])(?:\S*\/)?sudo(\s|$)/.test(normalizeCommand(command));
}

export function bashApproval(command: string, state: RunState): ApprovalRequest | null {
  if (usesSudo(command)) {
    return { title: 'Run an admin command', detail: command, reason: 'Admin (sudo) commands always need your OK.' };
  }
  if (state.tainted && !isSimpleReadCommand(command)) {
    return {
      title: 'Run a command',
      detail: command,
      reason: `I read content from ${state.tainted} in this task, so shell commands need your OK.`,
    };
  }
  return null;
}

/** `force`: the owner set "ask" for this tool, so reads ask too. */
export function mcpApproval(toolName: string, input: unknown, force = false): ApprovalRequest | null {
  if (!isExternalMcpTool(toolName)) return null;
  const [, server = '', tool = ''] = toolName.split('__');
  if (!force && READ_ONLY_VERB.test(tool.charAt(0).toLowerCase() + tool.slice(1))) return null;
  let detail = '';
  try { detail = JSON.stringify(input, null, 1); } catch { /* unprintable */ }
  return {
    title: `Use ${server}: ${tool.replace(/_/g, ' ')}`,
    detail,
    reason: force ? 'You asked to approve this every time.' : 'Integrations need your OK before they change anything.',
  };
}
