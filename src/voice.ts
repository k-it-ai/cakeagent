import { execFile } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { CakeSettings } from './types.js';
import { DEFAULT_SETTINGS } from './types.js';
import { log } from './logger.js';

let DATA_DIR = '';
// Built and owned by root (setup.sh voice), so the bot never runs a binary
// that the agent could have replaced. WHISPER_CLI is for development.
const WHISPER_DIR = '/opt/cakeagent-whisper';
const WHISPER_LOCAL = resolve(process.env.WHISPER_CLI || join(WHISPER_DIR, 'bin', 'whisper-cli'));

/** The speech model file: the voice job's copy, else one in data/models (development). */
function whisperModelPath(settings: CakeSettings): { name: string; path: string } {
  const name = /^[a-z0-9.-]{1,32}$/.test(settings.voiceSttModel) ? settings.voiceSttModel : 'base';
  const file = `ggml-${name}.bin`;
  const system = join(WHISPER_DIR, 'models', file);
  return { name, path: existsSync(system) ? system : join(DATA_DIR || resolve('data'), 'models', file) };
}

/** The edge-tts release installed into the bot's venv (bumped with CakeAgent updates). */
export const EDGE_TTS_VERSION = '7.4.3';

// Edge TTS is installed into a virtualenv under the data directory. The
// service runs with ProtectHome=true, so a ~/.local install would be visible
// to the installer but invisible to the running process.
export function edgeTtsPath(): string {
  if (process.env.EDGE_TTS_BIN) return resolve(process.env.EDGE_TTS_BIN);
  return join(DATA_DIR || resolve('data'), 'venv', 'bin', 'edge-tts');
}

export function initVoice(dataDir: string): void {
  DATA_DIR = dataDir;
}

/** A private (0700) folder per job: no other user can plant files in it. */
function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'cakeagent-voice-'));
}

function execAsync(cmd: string, args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

/** Whisper JSON → text; with timestamps, one "[mm:ss] …" line per ~minute. */
export function transcriptText(result: { transcription?: Array<{ text?: string; offsets?: { from?: number } }> }, timestamps = false): string {
  const segs = result.transcription ?? [];
  if (!timestamps) return segs.map(s => s.text ?? '').join(' ').replace(/\s+/g, ' ').trim();
  const lines: string[] = [];
  let cur = '', start = -1;
  const stamp = (ms: number) => { const t = Math.floor(ms / 1000); const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
    return `[${h ? `${h}:` : ''}${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}]`; };
  for (const seg of segs) {
    const from = seg.offsets?.from ?? 0;
    // A new line once the current one spans a minute: each segment sits under its own time.
    if (start >= 0 && from - start >= 60_000 && cur.trim()) { lines.push(`${stamp(start)} ${cur.replace(/\s+/g, ' ').trim()}`); cur = ''; start = -1; }
    if (start < 0) start = from;
    cur += ` ${seg.text ?? ''}`;
  }
  if (cur.trim()) lines.push(`${stamp(Math.max(0, start))} ${cur.replace(/\s+/g, ' ').trim()}`);
  return lines.join('\n');
}

export async function transcribeAudio(
  audio: Buffer,
  settings: CakeSettings,
  opts: { long?: boolean } = {},
): Promise<string | null> {
  const dir = tmpDir();
  const oggFile = join(dir, 'in.ogg');
  const wavFile = join(dir, 'in.wav');

  try {
    const { path: modelPath } = whisperModelPath(settings);
    if (!existsSync(modelPath)) {
      log.warn({ context: 'voice', modelPath }, 'Model not found');
      return null;
    }
    writeFileSync(oggFile, audio, { mode: 0o600, flag: 'wx' });
    await execAsync('ffmpeg', ['-loglevel', 'error', '-i', oggFile, '-ar', '16000', '-ac', '1', '-f', 'wav', '-y', wavFile], opts.long ? 10 * 60_000 : 60_000);

    const outPrefix = join(dir, 'out');
    // A meeting recording may take a while on a small server (base model,
    // roughly 5–20× faster than real time on CPU).
    // -l auto: without it whisper-cli takes everything for English and translates it.
    await execAsync(WHISPER_LOCAL, ['-m', modelPath, '-l', 'auto', '-f', wavFile, '-oj', '-of', outPrefix, '-np'], opts.long ? 90 * 60_000 : 120_000);

    const jsonFile = outPrefix + '.json';
    if (existsSync(jsonFile)) {
      const text = transcriptText(JSON.parse(readFileSync(jsonFile, 'utf-8')), opts.long);
      return text || null;
    }
    return null;
  } catch (err) {
    log.error({ context: 'voice', err: (err as Error).message }, 'STT failed');
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function synthesizeSpeech(
  text: string,
  settings: CakeSettings,
): Promise<Buffer | null> {
  const dir = tmpDir();
  const mp3File = join(dir, 'out.mp3');
  const oggFile = join(dir, 'out.ogg');

  try {
    const voice = settings.voiceTtsVoice || 'en-US-AriaNeural';
    const spoken = text.trim().slice(0, 4000);
    if (!spoken) return null;
    // --text=… so a reply that starts with "-" is not read as an option.
    await execAsync(edgeTtsPath(), [`--voice=${voice}`, `--text=${spoken}`, '--write-media', mp3File]);

    if (!existsSync(mp3File)) {
      log.warn({ context: 'voice' }, 'edge-tts produced no output');
      return null;
    }

    await execAsync('ffmpeg', ['-i', mp3File, '-c:a', 'libopus', '-b:a', '48k', '-y', oggFile]);
    if (!existsSync(oggFile)) {
      log.warn({ context: 'voice' }, 'ffmpeg did not produce an OGG file');
      return null;
    }
    return readFileSync(oggFile);
  } catch (err) {
    log.error({ context: 'voice', err: (err as Error).message }, 'TTS failed');
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function checkVoiceDeps(
  settings: CakeSettings = DEFAULT_SETTINGS,
): Promise<{ stt: boolean; tts: boolean; missing: string[] }> {
  const missing: string[] = [];
  const { name: modelName, path: modelPath } = whisperModelPath(settings);

  const whisper = existsSync(WHISPER_LOCAL);
  const model = existsSync(modelPath);
  let ffmpeg = false;
  try {
    await execAsync('ffmpeg', ['-version'], 10_000);
    ffmpeg = true;
  } catch { missing.push('ffmpeg (required for audio conversion)'); }

  const stt = whisper && model && ffmpeg;
  if (!whisper) missing.push('whisper-cli (voice setup in /settings)');
  if (!model) missing.push(`whisper model ggml-${modelName}.bin`);

  const edgeTts = edgeTtsPath();
  const tts = existsSync(edgeTts) && ffmpeg;
  if (!existsSync(edgeTts)) missing.push('edge-tts (run voice setup from /settings)');

  return { stt, tts, missing };
}
