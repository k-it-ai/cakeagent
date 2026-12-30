import { execFile } from 'node:child_process';
import { writeFileSync, readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { CakeSettings } from './types.js';
import { SPEECH_FILES, type Segment, type SttResult } from './stt.js';
import { log } from './logger.js';

let DATA_DIR = '';
// Put there by root (setup.sh voice), so the agent cannot replace what the bot
// runs. SPEECH_DIR is for development.
const speechDir = () => resolve(process.env.SPEECH_DIR || '/opt/cakeagent-speech');
const STT = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './stt.ts' : './stt.js', import.meta.url));

/** The edge-tts release in the bot's venv; an older one is replaced at startup. */
const EDGE_TTS_VERSION = '7.4.3';

// Edge TTS is installed into a virtualenv under the data directory. The
// service runs with ProtectHome=true, so a ~/.local install would be visible
// to the installer but invisible to the running process.
const venvDir = () => join(DATA_DIR || resolve('data'), 'venv');
function edgeTtsPath(): string {
  if (process.env.EDGE_TTS_BIN) return resolve(process.env.EDGE_TTS_BIN);
  return join(venvDir(), 'bin', 'edge-tts');
}

export function initVoice(dataDir: string): void {
  DATA_DIR = dataDir;
}

/** A private (0700) folder per job: no other user can plant files in it. */
function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'cakeagent-voice-'));
}

function execAsync(cmd: string, args: string[], timeout = 60_000, env = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

/** Sentences → text; with timestamps, one "[mm:ss] …" line per ~minute. */
export function transcriptText(segments: Segment[], timestamps = false): string {
  if (!timestamps) return segments.map(s => s.text).join(' ');
  const lines: string[] = [];
  let start = -Infinity;
  for (const { start: at, text } of segments) {
    if (at - start < 60) { lines[lines.length - 1] += ` ${text}`; continue; }
    start = at;
    const two = (n: number) => String(Math.floor(n) % 60).padStart(2, '0');
    lines.push(`[${at >= 3600 ? `${Math.floor(at / 3600)}:` : ''}${two(at / 60)}:${two(at)}] ${text}`);
  }
  return lines.join('\n');
}

/** The transcript, or in words for the owner what went wrong. */
export async function transcribeAudio(audio: Buffer, opts: { long?: boolean } = {}): Promise<{ text: string } | { problem: string }> {
  if (!(await voiceReady()).stt) return { problem: 'Speech recognition is not installed. Tap Voice In in /settings to set it up.' };
  const dir = tmpDir();
  try {
    const file = join(dir, 'audio');
    writeFileSync(file, audio, { mode: 0o600, flag: 'wx' });
    // One core takes about 15 s per minute of speech. The process gets none of
    // the bot's environment: that holds keys, and it needs only a PATH.
    // (Node's own options are passed on for the TypeScript loader of the tests.)
    const out = await execAsync(process.execPath, [...(STT.endsWith('.ts') ? process.execArgv : []), STT, speechDir(), file],
      opts.long ? 90 * 60_000 : 5 * 60_000, { PATH: process.env.PATH });
    const r = JSON.parse(out) as SttResult;
    if ('unsupported' in r) {
      const name = new Intl.DisplayNames('en', { type: 'language' }).of(r.unsupported) ?? r.unsupported;
      return { problem: `That sounded like ${name}. I understand English, German and Russian.` };
    }
    const text = transcriptText(r.segments, opts.long);
    return text ? { text } : { problem: 'I could not make out any words. Please say it again, a little longer, or type it.' };
  } catch (err) {
    log.error({ context: 'voice', err: (err as Error).message }, 'STT failed');
    return { problem: 'The speech recognition failed. Please try again or type it.' };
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

/** What works right now: speech recognition (the voice job) and spoken replies (edge-tts). */
export async function voiceReady(): Promise<{ stt: boolean; tts: boolean }> {
  const ffmpeg = await execAsync('ffmpeg', ['-version'], 10_000).then(() => true, () => false);
  return {
    stt: ffmpeg && SPEECH_FILES.every(f => existsSync(join(speechDir(), f))),
    tts: ffmpeg && existsSync(edgeTtsPath()),
  };
}

/** Whether edge-tts is there in another version than this release wants. */
export function edgeTtsOutdated(): boolean {
  if (process.env.EDGE_TTS_BIN || !existsSync(edgeTtsPath())) return false;
  const lib = join(venvDir(), 'lib');
  return !readdirSync(lib).some(py => existsSync(join(lib, py, 'site-packages', `edge_tts-${EDGE_TTS_VERSION}.dist-info`)));
}

/** Python's edge-tts (the npm package is abandoned) in a venv of our own; pinned, so a new release comes with a CakeAgent update. */
export async function installEdgeTts(): Promise<void> {
  const venv = venvDir();
  if (!existsSync(join(venv, 'bin', 'python'))) await execAsync('python3', ['-m', 'venv', venv], 120_000);
  await execAsync(join(venv, 'bin', 'pip'), ['install', '--disable-pip-version-check', `edge-tts==${EDGE_TTS_VERSION}`], 300_000);
  if (!existsSync(edgeTtsPath())) throw new Error('edge-tts installation did not produce a runnable binary');
}
