import type { Channel, TelegramUpdate, BotCommand, CakeSettings, Button, SendOptions } from '../src/types.js';
import { MAIL_ALERT_ICON, MAX_CARD_TEXT } from '../src/types.js';
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import { log } from '../src/logger.js';
import { MODELS } from '../src/provider.js';

/** Acquire a single-instance lock for the given bot token.
 * Creates a lock file at /tmp/cakeagent-<sha256(token)>.lock (or in `dir`).
 * Returns a cleanup function that releases the lock.
 * Throws if another live instance already holds the lock. */
export function acquireTelegramLock(token: string, dir = '/tmp'): () => void {
  const hash = createHash('sha256').update(token).digest('hex').slice(0, 32);
  const lockPath = `${dir}/cakeagent-${hash}.lock`;
  const own = `${lockPath}.${randomUUID()}`;
  // Linked into place complete with its PID: it fails if the lock exists, and
  // nobody ever sees a lock without an owner.
  const create = (): boolean => {
    try {
      writeFileSync(own, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
      linkSync(own, lockPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw new Error(`Failed to acquire Telegram lock: ${(err as Error).message}`, { cause: err });
    } finally {
      rmSync(own, { force: true });
    }
  };
  const holder = (path: string): number => {
    try { return parseInt(readFileSync(path, 'utf-8').trim(), 10); } catch { return NaN; }
  };
  // EPERM: the process exists but belongs to someone else (still alive).
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
  };
  const refuseLive = (pid: number) => {
    if (pid > 0 && pid !== process.pid && alive(pid)) {
      throw new Error(`Another CakeAgent instance is already running for this bot token (PID ${pid}).`);
    }
  };
  if (!create()) {
    refuseLive(holder(lockPath));
    // Stale. Moved aside rather than deleted: if another start has replaced it
    // since the check, what was moved is that one's live lock, and it goes back.
    const aside = `${own}.old`;
    try { renameSync(lockPath, aside); } catch { /* already gone */ }
    try {
      refuseLive(holder(aside));
    } catch (err) {
      try { linkSync(aside, lockPath); } catch { /* a third start took it */ }
      throw err;
    } finally {
      rmSync(aside, { force: true });
    }
    if (!create()) throw new Error('Another CakeAgent instance is starting for this bot token.');
  }
  return () => { rmSync(lockPath, { force: true }); };
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** One Bot API call (JSON or a multipart form), retrying up to three 429s. */
async function call(token: string, method: string, body: string | FormData | undefined, timeoutMs: number, signal?: AbortSignal, retries = 0): Promise<any> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    ...(typeof body === 'string' ? { headers: { 'Content-Type': 'application/json' } } : {}),
    body,
    signal: combineSignal(signal, timeoutMs),
  });
  let json: { ok: boolean; result?: any; description?: string; parameters?: { retry_after?: number } };
  try {
    json = await res.json() as typeof json;
  } catch {
    throw new Error(`Telegram ${method}: invalid JSON response (HTTP ${res.status})`);
  }
  if (!json.ok) {
    if (res.status === 429 && retries < 3) {
      const wait = Math.min(Math.max(json.parameters?.retry_after ?? 5, 1), 60) * 1000;
      await new Promise(r => setTimeout(r, wait));
      return call(token, method, body, timeoutMs, signal, retries + 1);
    }
    throw new Error(`Telegram ${method}: ${json.description ?? `HTTP ${res.status}`}`);
  }
  return json.result;
}

function tg(token: string, method: string, body?: unknown, signal?: AbortSignal): Promise<any> {
  return call(token, method, body ? JSON.stringify(body) : undefined, method === 'getUpdates' ? 45_000 : 30_000, signal);
}

function tgForm(token: string, method: string, form: FormData): Promise<any> {
  return call(token, method, form, 120_000);
}

function safeCut(text: string, cut: number): number {
  // Don't split a UTF-16 surrogate pair (emoji, some CJK extensions).
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF) return cut - 1;
  }
  return cut;
}

function chunkText(text: string, maxLen = 3800): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) { chunks.push(remaining); break; }
    let cut = remaining.lastIndexOf('\n\n', maxLen);
    if (cut <= 0) cut = remaining.lastIndexOf('\n', maxLen);
    if (cut <= 0) cut = remaining.lastIndexOf(' ', maxLen);
    if (cut <= 0) cut = maxLen;
    cut = safeCut(remaining, cut);
    if (cut <= 0) cut = Math.min(maxLen, remaining.length);
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }
  return chunks;
}

/** Forwarded (or inserted through another bot): not the owner's own words. */
function isOutside(m: any, ownerId: string): boolean {
  return !!m.via_bot || (!!m.forward_origin && String(m.forward_origin.sender_user?.id ?? '') !== ownerId);
}

function originName(m: any): string {
  const o = m.forward_origin ?? {};
  return o.sender_user?.first_name ?? o.sender_user_name ?? (o.sender_chat ?? o.chat)?.title ?? m.via_bot?.username ?? 'someone';
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderMarkdownText(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\*(.+?)\*/g, '<i>$1</i>')
    .replace(/__(.+?)__/g, '<u>$1</u>')
    .replace(/~~(.+?)~~/g, '<s>$1</s>');
}

export function markdownToHtml(text: string): string {
  // Tokenise fenced/inline code first, then apply markdown only to the
  // surrounding prose. This prevents ** or _ inside code from becoming HTML.
  // Only a language name alone on the opening line is left out.
  const token = /```(?:[\w+#.-]*\n)?([\s\S]*?)```|`([^`\n]+)`/g;
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(text)) !== null) {
    out += renderMarkdownText(text.slice(last, match.index));
    if (match[1] !== undefined) out += `<pre>${escapeHtml(match[1].trimEnd())}</pre>`;
    else out += `<code>${escapeHtml(match[2] ?? '')}</code>`;
    last = token.lastIndex;
  }
  out += renderMarkdownText(text.slice(last));
  return out;
}

function buildButtons(rows: Button[][]): any {
  return {
    inline_keyboard: rows.map(row => row.map(b => ({
      text: b.text.slice(0, 64),
      // Telegram rejects callback_data over 64 bytes.
      callback_data: Buffer.byteLength(b.data, 'utf-8') <= 64 ? b.data : b.data.slice(0, 32),
    }))),
  };
}

const settingsText = (s: CakeSettings) =>
  `⚙️ <b>Settings</b>\nModel: <code>${s.model}</code>\nThinking: <code>${s.thinkingLevel}</code>`;

function buildSettingsKeyboard(settings: CakeSettings): any {
  const btn = (label: string, data: string) => ({ text: label, callback_data: data });
  const mark = (active: boolean, label: string) => active ? `${label} ✓` : label;
  const isModel = (m: string) => settings.model.includes(m);
  const isThink = (t: string) => settings.thinkingLevel === t;

  return {
    inline_keyboard: [
      [
        btn(mark(isModel('haiku'), 'Haiku'), `model:${MODELS.haiku}`),
        btn(mark(isModel('sonnet'), 'Sonnet'), `model:${MODELS.sonnet}`),
        btn(mark(isModel('opus'), 'Opus'), `model:${MODELS.opus}`),
      ],
      [
        btn(mark(isThink('off'), 'Think: Off'), 'thinking:off'),
        btn(mark(isThink('low'), 'Low'), 'thinking:low'),
        btn(mark(isThink('medium'), 'Med'), 'thinking:medium'),
        btn(mark(isThink('high'), 'High'), 'thinking:high'),
      ],
      [
        btn(mark(settings.voiceReceive, 'Voice In'), 'voiceReceive:toggle'),
        btn(mark(settings.voiceSend, 'Voice Out'), 'voiceSend:toggle'),
      ],
      [
        btn(mark(!!settings.morningCheckinCron, 'Morning Brief'), 'morningCheckin:toggle'),
        btn(mark(!!settings.eveningNoteCron, 'Evening Note'), 'eveningNote:toggle'),
      ],
    ],
  };
}

export function createTelegramChannel(
  token: string,
  ownerChatId: string,
  persistOffset?: { load: () => number; save: (offset: number) => void },
): Channel {
  let offset = persistOffset?.load() ?? 0;
  let typingInterval: ReturnType<typeof setInterval> | null = null;

  return {

    async *poll(signal: AbortSignal): AsyncGenerator<TelegramUpdate> {
      while (!signal.aborted) {
        try {
          const updates = await tg(token, 'getUpdates', {
            offset,
            timeout: 30,
            allowed_updates: ['message', 'callback_query'],
          }, signal);

          for (const u of updates) {
            offset = u.update_id + 1;

            if (u.callback_query) {
              const cq = u.callback_query;
              const chatId = String(cq.message?.chat?.id ?? '');
              if (chatId !== ownerChatId) {
                persistOffset?.save(offset);
                continue;
              }
              yield {
                type: 'callback_query',
                callbackQuery: {
                  id: cq.id,
                  chatId,
                  messageId: cq.message?.message_id ?? 0,
                  data: cq.data ?? '',
                  senderId: String(cq.from?.id ?? ''),
                },
              };
              // Persist only after the consumer has handled the update. A crash
              // during handling replays it instead of silently losing it.
              persistOffset?.save(offset);
              continue;
            }

            if (u.message) {
              const m = u.message;
              const chatId = String(m.chat.id);
              if (chatId !== ownerChatId) {
                persistOffset?.save(offset);
                continue;
              }

              const reply = m.reply_to_message;
              const audioDoc = !!m.document && (/^audio\//.test(m.document.mime_type ?? '') ||
                /\.(m4a|mp3|wav|ogg|oga|opus|aac|flac|amr|3gp)$/i.test(m.document.file_name ?? ''));
              yield {
                type: 'message',
                message: {
                  id: `tg_${m.message_id}_${chatId}`,
                  text: m.text ?? m.caption
                    ?? (m.photo ? '[Photo]' : null)
                    ?? (m.document ? `[Document: ${m.document.file_name ?? 'file'}]` : null)
                    ?? (m.sticker ? `[Sticker${m.sticker.emoji ? ': ' + m.sticker.emoji : ''}]` : null)
                    ?? (m.contact ? `[Contact: ${m.contact.first_name}${m.contact.last_name ? ' ' + m.contact.last_name : ''} — ${m.contact.phone_number}]` : null)
                    ?? (m.location ? `[Location: ${m.location.latitude}, ${m.location.longitude}]` : null)
                    ?? (m.poll ? `[Poll: "${m.poll.question}" — ${m.poll.options?.map((o: any) => o.text).join(', ')}]` : null)
                    ?? undefined,
                  // Audio sent as a file (a recorder app's .m4a) counts as audio, not as a document.
                  voiceFileId: m.voice?.file_id ?? m.audio?.file_id ?? (audioDoc ? m.document.file_id : undefined),
                  audioSeconds: m.voice?.duration ?? m.audio?.duration ?? undefined,
                  audioBytes: audioDoc ? m.document.file_size : undefined,
                  photoFileId: m.photo ? m.photo[m.photo.length - 1]?.file_id : undefined,
                  documentFileId: audioDoc ? undefined : m.document?.file_id ?? undefined,
                  documentName: m.document?.file_name ?? undefined,
                  senderId: String(m.from?.id ?? ''),
                  senderName: m.from?.first_name ?? 'Unknown',
                  chatId,
                  timestamp: m.date * 1000,
                  replyTo: reply ? {
                    text: m.quote?.text ?? reply.text ?? reply.caption,
                    senderName: reply.from?.first_name,
                    outside: isOutside(reply, ownerChatId) || Object.values(MAIL_ALERT_ICON).some(i => reply.text?.startsWith(i)),
                  } : undefined,
                  forwardedFrom: isOutside(m, ownerChatId) ? originName(m) : undefined,
                },
              };
              persistOffset?.save(offset);
            }
          }
        } catch (err) {
          if (signal.aborted) break;
          log.error({ context: 'telegram', err: (err as Error).message }, 'Poll error');
          await new Promise(r => setTimeout(r, 5000));
        }
      }
    },

    async send(chatId: string, text: string, opts?: SendOptions): Promise<void> {
      if (!text) return;
      const silent = opts?.silent ? { disable_notification: true } : {};
      for (const chunk of chunkText(text)) {
        const html = markdownToHtml(chunk);
        try {
          await tg(token, 'sendMessage', {
            chat_id: chatId,
            text: html,
            parse_mode: 'HTML',
            ...silent,
          });
        } catch (htmlErr) {
          // Fall back to plain text for malformed HTML / unsupported markup.
          try {
            await tg(token, 'sendMessage', { chat_id: chatId, text: chunk, ...silent });
          } catch (plainErr) {
            log.error({ context: 'telegram', err: (plainErr as Error).message }, 'Send failed');
            throw new Error(`Telegram send failed: ${(plainErr as Error).message}`);
          }
          log.warn({ context: 'telegram', err: (htmlErr as Error).message }, 'HTML send failed; sent as plain text');
        }
      }
    },

    async sendFile(chatId: string, filePath: string, caption?: string): Promise<void> {
      const maxBytes = 50 * 1024 * 1024;
      // Re-open with O_NOFOLLOW at send time. The path was validated when the
      // tool was called, but the agent can still change its own workspace
      // before queued side effects are flushed; this prevents swapping in a
      // symlink to .env between validation and upload.
      const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      let data: Buffer;
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) throw new Error('Not a regular file');
        if (st.size > maxBytes) throw new Error(`File too large to send: ${st.size} bytes (max ${maxBytes})`);
        data = readFileSync(fd);
        // The file can grow between fstat() and the read (the agent owns its
        // workspace), so enforce the cap again on the bytes in hand.
        if (data.byteLength > maxBytes) throw new Error(`File too large to send: over ${maxBytes} bytes`);
      } finally {
        closeSync(fd);
      }
      const name = basename(filePath).replace(/[\r\n"\\;]/g, '_').slice(0, 200) || 'file';
      const ext = extname(filePath).toLowerCase();
      const isImage = ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext);
      const form = new FormData();
      form.set('chat_id', chatId);
      const field = isImage ? 'photo' : 'document';
      form.set(field, new Blob([new Uint8Array(data)]), name);
      if (caption) form.set('caption', caption.slice(0, 1024));
      await tgForm(token, isImage ? 'sendPhoto' : 'sendDocument', form);
    },

    async sendVoice(chatId: string, audio: Buffer): Promise<void> {
      const form = new FormData();
      form.set('chat_id', chatId);
      form.set('voice', new Blob([new Uint8Array(audio)], { type: 'audio/ogg' }), 'voice.ogg');
      await tgForm(token, 'sendVoice', form);
    },

    startTyping(chatId: string): void {
      this.stopTyping();
      const send = () => tg(token, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
      send();
      typingInterval = setInterval(send, 4000);
    },

    stopTyping(): void {
      if (typingInterval) { clearInterval(typingInterval); typingInterval = null; }
    },

    async downloadFile(fileId: string): Promise<Buffer> {
      const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB — Telegram bot limit
      const file = await tg(token, 'getFile', { file_id: fileId });
      const filePath = typeof file?.file_path === 'string' ? file.file_path : '';
      if (!filePath || filePath.includes('..') || filePath.includes('\\')) {
        throw new Error('Telegram returned an invalid file path');
      }
      const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
      const url = `https://api.telegram.org/file/bot${token}/${encodedPath}`;
      const res = await fetch(url, { signal: combineSignal(undefined, 60_000) });
      if (!res.ok) throw new Error(`File download failed: HTTP ${res.status}`);
      const contentLength = Number(res.headers.get('content-length') || 0);
      if (contentLength > MAX_FILE_SIZE) throw new Error(`File too large: ${contentLength} bytes`);
      const reader = res.body?.getReader();
      if (!reader) throw new Error('Telegram file response had no body');
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_FILE_SIZE) {
          await reader.cancel();
          throw new Error(`File too large: over ${MAX_FILE_SIZE} bytes`);
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks.map(c => Buffer.from(c)));
    },

    async sendSettingsKeyboard(chatId: string, settings: CakeSettings): Promise<number> {
      const result = await tg(token, 'sendMessage', {
        chat_id: chatId,
        text: settingsText(settings),
        parse_mode: 'HTML',
        reply_markup: buildSettingsKeyboard(settings),
      });
      return result.message_id;
    },

    async updateSettingsKeyboard(chatId: string, messageId: number, settings: CakeSettings): Promise<void> {
      await tg(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: settingsText(settings),
        parse_mode: 'HTML',
        reply_markup: buildSettingsKeyboard(settings),
      }).catch(err => log.error({ context: 'telegram', err: err.message }, 'Settings keyboard update failed'));
    },

    async answerCallback(callbackId: string, text?: string): Promise<void> {
      await tg(token, 'answerCallbackQuery', { callback_query_id: callbackId, text: text?.slice(0, 190) })
        .catch(err => log.error({ context: 'telegram', err: err.message }, 'answerCallback failed'));
    },

    async sendButtons(chatId: string, text: string, buttons: Button[][], opts?: SendOptions): Promise<number> {
      const body = {
        chat_id: chatId,
        text: markdownToHtml(text.slice(0, MAX_CARD_TEXT)),
        parse_mode: 'HTML',
        reply_markup: buildButtons(buttons),
        ...(opts?.silent ? { disable_notification: true } : {}),
      };
      try {
        const result = await tg(token, 'sendMessage', body);
        return result.message_id;
      } catch {
        const result = await tg(token, 'sendMessage', { ...body, text: text.slice(0, MAX_CARD_TEXT), parse_mode: undefined });
        return result.message_id;
      }
    },

    async editMessage(chatId: string, messageId: number, text: string, buttons?: Button[][]): Promise<void> {
      await tg(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: markdownToHtml(text.slice(0, MAX_CARD_TEXT)),
        parse_mode: 'HTML',
        reply_markup: buttons ? buildButtons(buttons) : { inline_keyboard: [] },
      }).catch(err => log.warn({ context: 'telegram', err: (err as Error).message }, 'editMessage failed'));
    },

    async setProfilePhoto(pngPath: string): Promise<void> {
      // Bot API 9.x: setMyProfilePhoto takes an InputProfilePhoto. Static
      // photos are uploaded as an attachment referenced by attach://name.
      const data = readFileSync(pngPath);
      const form = new FormData();
      form.set('photo', JSON.stringify({ type: 'static', photo: 'attach://avatar' }));
      form.set('avatar', new Blob([new Uint8Array(data)], { type: 'image/png' }), 'avatar.png');
      await tgForm(token, 'setMyProfilePhoto', form);
    },

    async setName(name: string): Promise<void> {
      await tg(token, 'setMyName', { name: name.slice(0, 64) });
    },

    /** The text on the bot's empty chat (≤512) and its profile line (≤120). */
    /** Each text only when given: setting one must not erase the other. */
    async setDescription(description: string | undefined, short: string | undefined): Promise<void> {
      if (description !== undefined) await tg(token, 'setMyDescription', { description: description.slice(0, 512) });
      if (short !== undefined) await tg(token, 'setMyShortDescription', { short_description: short.slice(0, 120) });
    },

    async deleteMessage(chatId: string, messageId: number): Promise<boolean> {
      try {
        await tg(token, 'deleteMessage', { chat_id: chatId, message_id: messageId });
        return true;
      } catch (err) {
        log.warn({ context: 'telegram', err: (err as Error).message }, 'deleteMessage failed');
        return false;
      }
    },

    async setCommands(commands: BotCommand[]): Promise<void> {
      await tg(token, 'setMyCommands', { commands }).catch(() => {});
    },
  };
}
