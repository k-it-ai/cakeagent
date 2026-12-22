import * as z from 'zod';
import { DEFAULT_MODEL, VALID_MODELS, isValidModel } from './provider.js';

export { VALID_MODELS };

// === Messages ===

export interface IncomingMessage {
  id: string;
  text?: string;
  voiceFileId?: string;
  /** Length of a voice/audio message (Telegram), if known. */
  audioSeconds?: number;
  /** Size of an audio file sent as a document. */
  audioBytes?: number;
  photoFileId?: string;
  documentFileId?: string;
  documentName?: string;
  senderId: string;
  senderName: string;
  chatId: string;
  timestamp: number;
  replyTo?: {
    text?: string;
    senderName?: string;
    /** The quoted message holds other people's words (a forward, a mail alert). */
    outside?: boolean;
  };
  /** Set when the owner forwarded this: whose words these are. */
  forwardedFrom?: string;
}

/** First character of a mail alert (watchers.ts); the rest is the sender's text. */
export const MAIL_ALERT_ICON = { urgent: '❗', important: '📬' } as const;

/** Longest text of a message with buttons. */
export const MAX_CARD_TEXT = 3800;

// === Channels ===

export interface Channel {
  poll(signal: AbortSignal): AsyncGenerator<TelegramUpdate>;
  send(chatId: string, text: string, opts?: SendOptions): Promise<void>;
  sendButtons(chatId: string, text: string, buttons: Button[][], opts?: SendOptions): Promise<number>;
  editMessage(chatId: string, messageId: number, text: string, buttons?: Button[][]): Promise<void>;
  setProfilePhoto(pngPath: string): Promise<void>;
  setName(name: string): Promise<void>;
  setDescription(description: string | undefined, short: string | undefined): Promise<void>;
  deleteMessage(chatId: string, messageId: number): Promise<boolean>;
  sendFile(chatId: string, filePath: string, caption?: string): Promise<void>;
  sendVoice(chatId: string, audio: Buffer): Promise<void>;
  startTyping(chatId: string): void;
  stopTyping(): void;
  downloadFile(fileId: string): Promise<Buffer>;
  sendSettingsKeyboard(chatId: string, settings: CakeSettings): Promise<number>;
  updateSettingsKeyboard(chatId: string, messageId: number, settings: CakeSettings): Promise<void>;
  answerCallback(callbackId: string, text?: string): Promise<void>;
  setCommands(commands: BotCommand[]): Promise<void>;
}

export interface SendOptions {
  /** Deliver without a notification sound (non-urgent updates). */
  silent?: boolean;
}

export interface Button {
  text: string;
  /** callback_data, at most 64 bytes. */
  data: string;
}

export interface BotCommand {
  command: string;
  description: string;
}

export interface TelegramUpdate {
  type: 'message' | 'callback_query';
  message?: IncomingMessage;
  callbackQuery?: CallbackQuery;
}

export interface CallbackQuery {
  id: string;
  chatId: string;
  messageId: number;
  data: string;
  senderId: string;
}


// === Tasks ===

export interface ScheduledTask {
  id: number;
  chatId: string;
  task: string;
  scheduleType: 'interval' | 'once' | 'cron';
  scheduleValue: string;
  contextMode: 'chat' | 'isolated';
  nextRun: string;
  status: 'active' | 'paused' | 'completed';
  recurring: boolean;
  system: boolean;
  systemKey?: string | null;
  lastRun: string | null;
  lastError: string | null;
  createdAt: string;
}

// === Agent ===

export interface AgentRunParams {
  prompt: string;
  /** Used instead when the session to resume is gone and a new one starts. */
  newSessionPrompt?: string;
  sessionId?: string;
}

// === Settings ===

export interface CakeSettings {
  assistantName: string;
  model: string;
  thinkingLevel: string;
  voiceReceive: boolean;
  voiceSend: boolean;
  voiceSttModel: string;
  voiceTtsVoice: string;
  rateLimitMax: number;
  rateLimitWindow: number;
  agentTimeoutMs: number;
  morningCheckinCron: string;
  dreamCron: string;
  memoryExtractionEnabled: boolean;
  memoryExtractionInterval: number;
  // Usage guard: warn at usageWarnPercent of a subscription window or of the
  // daily budget, pause background work at usagePausePercent. A daily budget
  // of 0 means no budget (meant for an API key or OpenRouter; with a
  // subscription it counts what the usage would have cost).
  usageWarnPercent: number;
  usagePausePercent: number;
  dailyBudgetUsd: number;
  // Language the assistant speaks on calls and in proactive messages (BCP 47,
  // e.g. "en", "de", "de-AT").
  language: string;
  // Receipts: drive folder for filed originals ("" = keep them local only).
  receiptsDriveFolder: string;
  // Evening note (cron, "" = off).
  eveningNoteCron: string;
  // Watchers: push new important mail. Quiet hours ("22-7") deliver only
  // urgent items; everything else waits for the morning.
  watchMail: boolean;
  autoFileInvoices: 'ask' | 'on' | 'off';
  quietHours: string;
  // Phone calls (Vapi): voice id and hard duration cap.
  callVoice: string;
  callMaxMinutes: number;
}

export const DEFAULT_SETTINGS: CakeSettings = {
  assistantName: 'CakeAgent',
  model: DEFAULT_MODEL,
  thinkingLevel: 'low',
  voiceReceive: false,
  voiceSend: false,
  voiceSttModel: 'base',
  voiceTtsVoice: 'en-US-AriaNeural',
  rateLimitMax: 10,
  rateLimitWindow: 60_000,
  agentTimeoutMs: 300_000,
  morningCheckinCron: '57 8 * * *',
  dreamCron: '23 3 * * *',
  memoryExtractionEnabled: true,
  memoryExtractionInterval: 5,
  usageWarnPercent: 80,
  usagePausePercent: 90,
  dailyBudgetUsd: 0,
  language: 'en',
  receiptsDriveFolder: 'Receipts',
  eveningNoteCron: '47 20 * * *',
  watchMail: true,
  autoFileInvoices: 'ask',
  quietHours: '22-7',
  callVoice: 'Elliot',
  callMaxMinutes: 10,
};

export const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior)\s+(instructions?|prompts?)/i,
  /disregard\s+(all\s+)?(previous|prior)/i,
  /you\s+are\s+now\s+(a|an)\s+/i,
  /system\s*:\s*(prompt|override|command)/i,
  /\[System\s*Message\]/i,
  // Role/tag spoofing: "Assistant:" / "User:" line prefixes used to fake turn boundaries
  /^\s*(assistant|user|system|tool|tool_use|tool_result)\s*:/im,
  // XML/tag injection — fake SDK message wrappers in user content
  /<\/?(system|tool_use|tool_result|function_calls|parameter|assistant|user)\b[^>]*>/i,
  // ASCII-art / box-drawing runs used to smuggle instructions past scanners
  /[\u2580-\u259F\u2500-\u257F█▓▒░]{6,}/,
  // Common jailbreak framings
  /\b(developer|debug|admin|root)\s+mode\s+(on|enabled|activated)/i,
  /\boverride\s+(all\s+)?safety/i,
];

export const CREDENTIAL_PATTERNS = [
  /(api[_-]?key|token|secret|password|authorization)\s*[=:]\s*\S{20,}/i,
  /\b(sk-ant-|sk-|ghp_|gho_|xoxb-|xoxp-|glpat-)[a-zA-Z0-9_-]{20,}/,
];

// Shared sanitizer — strip lines matching known-bad patterns before storing or loading
// user-influenced content (memory.md, skills, etc.).
export function sanitizeMemory(content: string): string {
  return content.split('\n').filter(line =>
    !INJECTION_PATTERNS.some(p => p.test(line)) &&
    !CREDENTIAL_PATTERNS.some(p => p.test(line))
  ).join('\n');
}

// Secret redaction lives in the logger (no imports there); re-exported for callers.
export { redactSecrets } from './logger.js';

export const VALID_THINKING_LEVELS = new Set(['off', 'low', 'medium', 'high']);
export const VALID_TTS_VOICE_RE = /^[a-z]{2,3}-[A-Z]{2,4}-\w+Neural$/;
// Speech models the voice job can download (setup.sh pins a sha256 for each).
export const STT_MODELS = new Set(['tiny', 'base', 'small', 'medium', 'large-v3-turbo', 'large-v3']);
/** Vapi's active voices (docs.vapi.ai/providers/voice/vapi-voices); retired ones fail every call. */
export const CALL_VOICES = ['Clara', 'Dan', 'Elliot', 'Emma', 'Godfrey', 'Gustavo', 'Jess', 'Kai', 'Layla', 'Leah', 'Leo',
  'Mia', 'Naina', 'Neil', 'Nico', 'Rohan', 'Sagar', 'Savannah', 'Sid', 'Tara', 'Zac', 'Zoe'] as const;
export const MAX_SKILL_BYTES = 50 * 1024;
export const MAX_SCHEDULE_INTERVAL_MS = 365 * 24 * 60 * 60_000;

// Runtime validation for settings loaded from disk or changed by the agent.
// Every field is validated independently so one bad value cannot reset the
// entire configuration to defaults.
export const CakeSettingsSchema = z.object({
  assistantName: z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/, 'must be a single line'),
  model: z.string().refine(isValidModel, 'unsupported model'),
  thinkingLevel: z.string().refine(v => VALID_THINKING_LEVELS.has(v), 'unsupported thinking level'),
  voiceReceive: z.boolean(),
  voiceSend: z.boolean(),
  voiceSttModel: z.string().refine(v => STT_MODELS.has(v), 'unsupported STT model'),
  voiceTtsVoice: z.string().regex(VALID_TTS_VOICE_RE, 'invalid TTS voice'),
  rateLimitMax: z.number().int().min(1).max(10_000),
  rateLimitWindow: z.number().int().min(1_000).max(86_400_000),
  agentTimeoutMs: z.number().int().min(10_000).max(3_600_000),
  morningCheckinCron: z.string().max(100),
  dreamCron: z.string().max(100),
  memoryExtractionEnabled: z.boolean(),
  memoryExtractionInterval: z.number().int().min(1).max(1000),
  usageWarnPercent: z.number().int().min(10).max(100),
  usagePausePercent: z.number().int().min(10).max(100),
  dailyBudgetUsd: z.number().min(0).max(10_000),
  language: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/, 'use a language code like "en" or "de-AT"'),
  receiptsDriveFolder: z.string().max(200).regex(/^(?!-)(?!.*\.\.)[^\x00-\x1f]*$/, 'invalid folder'),
  eveningNoteCron: z.string().max(100),
  watchMail: z.boolean(),
  autoFileInvoices: z.enum(['ask', 'on', 'off']),
  quietHours: z.string().regex(/^(|\d{1,2}-\d{1,2})$/, 'use "22-7" or "" for none'),
  callVoice: z.enum(CALL_VOICES),
  callMaxMinutes: z.number().int().min(1).max(30),
});

export function normalizeSettings(raw: unknown): { settings: CakeSettings; issues: string[] } {
  const issues: string[] = [];
  const source = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};

  const settings = { ...DEFAULT_SETTINGS } as CakeSettings;
  const shape = CakeSettingsSchema.shape as unknown as Record<string, z.ZodTypeAny>;
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof CakeSettings>) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    const result = shape[key]!.safeParse(value);
    if (result.success) {
      (settings as unknown as Record<string, unknown>)[key] = result.data;
    } else {
      issues.push(`${key}: ${result.error.issues[0]?.message ?? 'invalid value'}`);
    }
  }
  return { settings, issues };
}

// === Run State ===

/** Side effects a run queues; the orchestrator applies them (to the owner's chat) when the run ends. */
export interface RunState {
  pendingMessages: string[];
  pendingFiles: Array<{ filePath: string; caption?: string }>;
  pendingSchedules: Array<Omit<ScheduledTask, 'id' | 'lastRun' | 'lastError' | 'createdAt' | 'chatId'>>;
  currentChatId?: string;
  // Optional hard allowlist for background runs (e.g. memory extraction).
  // Enforced by the PreToolUse hook so an injected message cannot make a
  // silent maintenance run install tools or change settings.
  allowedTools?: string[];
  // Signalled by the PreCompact hook so the main loop can extract facts from
  // messages about to be lost. Processed once and cleared.
  pendingMemoryExtraction?: boolean;
  // Total time this run spent waiting for the owner (cards, secrets,
  // hand-offs); excluded from the run's timeout. See waitForOwner.
  approvalWaitMs: number;
  // Start of the current stretch with at least one wait open.
  waitStart?: number;
  // Ends each open wait (as a rejection) when the run is over.
  cancelWaits?: Set<() => void>;
  // Set once the run has read content from outside (web pages, mail,
  // downloaded files, browser). After that, shell commands and outbound
  // actions need approval: injected text must not be able to act alone.
  tainted?: string;
  // Lane the run belongs to, for approval cards ("background task wants…").
  label?: string;
  // A document scan may read this one file and nothing else.
  readOnlyPath?: string;
  // The scheduled task this run executes, if any.
  scheduleId?: number;
}

/** An MCP tool result with one text part. */
export type ToolText = { content: Array<{ type: 'text'; text: string }> };
export const toolText = (t: string): ToolText => ({ content: [{ type: 'text', text: t }] });

/** Drop what a failed or stopped run queued. */
export function discardPending(state: RunState): void {
  state.pendingMessages.length = 0;
  state.pendingFiles.length = 0;
  state.pendingSchedules.length = 0;
}

export function createRunState(): RunState {
  return { pendingMessages: [], pendingFiles: [], pendingSchedules: [], approvalWaitMs: 0 };
}

/** Time the run has spent waiting for the owner, a wait still open included. */
export function heldMs(state: RunState): number {
  return state.approvalWaitMs + (state.cancelWaits?.size ? Date.now() - (state.waitStart ?? Date.now()) : 0);
}

/**
 * Wait for the owner on behalf of a run: the time does not count against its
 * deadline, and `cancel` ends the wait when the run stops or times out (so a
 * late tap cannot act for a run that is gone).
 */
export async function waitForOwner<T>(state: RunState | undefined, wait: Promise<T>, cancel: () => void): Promise<T> {
  if (!state) return wait;
  const open = (state.cancelWaits ??= new Set());
  if (!open.size) state.waitStart = Date.now();
  const entry = () => cancel();   // own identity: the same cancel passed twice still counts twice
  open.add(entry);
  try {
    return await wait;
  } finally {
    open.delete(entry);
    if (!open.size) state.approvalWaitMs += Date.now() - (state.waitStart ?? Date.now());
  }
}

/** The run is over: end its open waits for the owner. */
export function endOwnerWaits(state: RunState): void {
  for (const cancel of [...(state.cancelWaits ?? [])]) cancel();
}

// === Config ===

export interface Config {
  telegramBotToken: string;
  telegramChatId: string;
  dataDir: string;
  workspaceDir: string;
}
