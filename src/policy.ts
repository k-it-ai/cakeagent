// What needs the owner's approval before it runs.
//
// The rules are deliberately few and predictable:
//  1. Every admin command (the admin_command tool asks; Bash refuses sudo).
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
import { splitMcpName } from './security.js';
import type { RunState } from './types.js';

// No "query": a tool of that name often runs any SQL it is given.
const READ_VERB = /^(get|list|search|read|find|fetch|describe|show|lookup|check|count|view|download|export)$/;
/** Words that change something wherever they stand in a tool's name. */
const CHANGE_VERB = /^(add|append|apply|approve|assign|cancel|clear|create|delete|destroy|disable|edit|enable|erase|exec|execute|grant|insert|install|invite|modify|mutate|overwrite|patch|publish|purge|remove|rename|replace|reset|revoke|send|set|submit|uninstall|unsubscribe|update|upsert|write)$/;
/** Also names of things (get_post, get_commit): they count after "and"/"or", or right after "list", where a thing would be plural. */
const CHANGE_OR_THING = /^(archive|book|buy|call|close|commit|copy|deploy|drop|email|forward|import|lock|mark|merge|message|move|open|order|pay|post|purchase|push|put|reply|restart|restore|run|save|schedule|share|start|stop|sync|transfer|trash|upload)$/;

/** Does a tool only read, going by its name? It starts with a reading verb and no other word changes something. */
function readsOnly(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!READ_VERB.test(words[0] ?? '') || /^check (in|out)\b/.test(words.join(' '))) return false;
  return !words.slice(1).some((w, i) => CHANGE_VERB.test(w) ||
    (CHANGE_OR_THING.test(w) && (/^(and|or|then)$/.test(words[i]!) || (i === 0 && words[0] === 'list'))));
}

/** Sender name of stored call results; recording transcripts start with RECORDING_MARK. */
export const CALL_SENDER = 'Phone call';
export const RECORDING_MARK = '[Meeting recording';
/** First words of a stored message the owner forwarded, or of a reply to such a message or a mail alert. */
export const FORWARD_MARK = '[Forwarded by the owner';
export const REPLY_MARK = '[Reply to outside content';

/** A stored chat message that holds other people's words (call result, recording, forward). */
export function storedMessageTaint(m: { sender_name?: string | null; content?: string | null }): string | null {
  if (m.sender_name === CALL_SENDER) return 'a phone call transcript';
  if (m.content?.startsWith(RECORDING_MARK)) return 'a meeting recording';
  if (m.content?.startsWith(FORWARD_MARK) || m.content?.startsWith(REPLY_MARK)) return 'a forwarded or quoted message';
  return null;
}

/** Tools whose results are untrusted outside content. */
export function taintSource(toolName: string): string | null {
  if (toolName === 'WebFetch' || toolName === 'WebSearch') return 'the web';
  if (toolName === 'mcp__cakeagent__web_fetch' || toolName === 'mcp__cakeagent__flight_prices') return 'the web';
  if (toolName === 'mcp__cakeagent__search_mcp_registry') return 'the web';
  if (/^mcp__cakeagent__(read_mail|search_mail|list_mail|save_mail_attachment|watch_digest|calendar_list|find_contact|browse)$/.test(toolName)) return 'mail, calendar or the browser';
  if (toolName === 'mcp__cakeagent__list_calls') return 'a phone call transcript';
  // Stored text that came from outside: scanned documents (also mailed
  // invoices filed without a run), receipts, tasks a routine added, drive files.
  if (/^mcp__cakeagent__(scan_document|list_receipts|find_subscriptions|task_list|drive_list|drive_download|list_audit_events|project)$/.test(toolName)) return 'a stored document or list';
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

function isExternalMcpTool(toolName: string): boolean {
  return toolName.startsWith('mcp__') && !toolName.startsWith('mcp__cakeagent__');
}

// No sort/uniq: `sort --compress-program=sh` runs a program, `sort -o` and
// `uniq IN OUT` write files.
const SIMPLE_READ_COMMAND = /^(ls|cat|head|tail|wc|grep|find|echo|date|pwd|df|du|free|uptime|whoami|stat|file|jq|which)(\s|$)/;
const SHELL_META = /[|;&`<>$()]/;

/** Quoted text and escaped characters: what bash does not expand. */
export const QUOTED = /\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g;

/** Commands that fetch from the network: what they print is outside content. */
const NETWORK_COMMAND = /(?:^|[\s;|&(/])(?:curl|wget|aria2c|https?|xh|gh|glab|gws|himalaya|ssh|scp|sftp|rsync|lynx|w3m|links|yt-dlp|[\w-]*(?:mail|calendar)[\w-]*\.(?:sh|py|js))(?=\s|$)|\bhttps?:\/\//i;

const GIT_FETCH = /^(?:clone|fetch|pull|ls-remote|submodule)$/;
const GIT_OPTION_WITH_VALUE = /^(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))$/;

export function fetchesFromNetwork(command: string): boolean {
  const c = normalizeCommand(command);
  if (NETWORK_COMMAND.test(c)) return true;
  const words = c.split(/[\s;|&()`]+/);
  return words.some((w, i) => {
    if (w !== 'git' && !w.endsWith('/git')) return false;
    let j = i + 1;
    while (words[j]?.startsWith('-')) j += GIT_OPTION_WITH_VALUE.test(words[j]!) ? 2 : 1;
    return GIT_FETCH.test(words[j] ?? '');
  });
}
// find options that run programs or write files; file -C writes a magic file.
const RUNS_OR_WRITES = /\s-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b|^file\b.*\s-[a-zA-Z]*C/;

export function isSimpleReadCommand(command: string): boolean {
  // A line break separates commands in bash; the normalizer folds it away.
  if (/[\r\n]/.test(command)) return false;
  // Braces and globs become further words: {-exec,sh,x}, or a file named -delete.
  const bare = command.replace(QUOTED, 'x');
  if (/[{}'"]/.test(bare) || (/^\s*(?:find|file)\b/.test(bare) && /[*?[]/.test(bare))) return false;
  const c = normalizeCommand(command);
  return SIMPLE_READ_COMMAND.test(c) && !SHELL_META.test(c) && !RUNS_OR_WRITES.test(c);
}

export function bashApproval(command: string, state: RunState): ApprovalRequest | null {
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
  const { server, tool } = splitMcpName(toolName);
  // Gateways call their tools <service>__<action>: the action decides.
  if (!force && readsOnly(tool.slice(tool.lastIndexOf('__') + 1))) return null;
  let detail = '';
  try { detail = JSON.stringify(input, null, 1); } catch { /* unprintable */ }
  return {
    title: `Use ${server}: ${tool.replace(/_/g, ' ')}`,
    detail,
    reason: force ? 'You asked to approve this every time.' : 'Integrations need your OK before they change anything.',
  };
}
