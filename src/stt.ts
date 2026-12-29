// Speech recognition, as a process of its own: voice.ts starts it for one
// recording, so its memory (about 170 MB) is free again afterwards and a long
// recording never blocks the bot.
//
// TinyASR (github.com/dkaraush/tinyasr) as its author's WebAssembly build: no
// compiler, any processor, and the code can reach nothing but its own memory.
// The voice job downloads it with the models (setup.sh, checksums).
//
// Usage: node stt.js <speech folder> <audio file>
// Prints {"segments":[{"start":0,"text":"…"}]} or {"unsupported":"fr"}.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Segment { start: number; text: string }
export type SttResult = { segments: Segment[] } | { unsupported: string };

/** The languages we listen for, and the model that knows each. */
const PACK: Record<string, string> = { en: 'en-ru-uk', ru: 'en-ru-uk', de: 'fr-de' };
/** Files in the speech folder. */
export const SPEECH_FILES = ['tinyasr.wasm', 'silero_vad.onnx', 'tinylid.bin', ...new Set(Object.values(PACK).map(p => `${p}.tzf`))];

const RATE = 16_000;
const CHUNK = 5 * RATE;
/** Heard before the language is decided. */
const HEAD = 90 * RATE;
/** The detector is taken at its word from here on. */
const SURE = 0.8;

type Exports = Record<string, (...args: Array<number | bigint>) => number> & { memory: WebAssembly.Memory };

class Recognizer {
  private x: Exports;
  private vad: Buffer;
  private models = new Map<string, number>();

  constructor(private dir: string) {
    const module = new WebAssembly.Module(readFileSync(join(dir, 'tinyasr.wasm')));
    this.x = new WebAssembly.Instance(module, { env: { now: () => performance.now() / 1000 } }).exports as unknown as Exports;
    this.vad = readFileSync(join(dir, 'silero_vad.onnx'));
  }

  // The memory can move with every call: views are made fresh each time.
  private text(p: number): string {
    const m = new Uint8Array(this.x.memory.buffer);
    return p ? Buffer.from(m.subarray(p, m.indexOf(0, p))).toString() : '';
  }

  /** Lend bytes (or samples) to the library for one call. */
  private lend<T>(data: Uint8Array | Float32Array, use: (p: number, n: number) => T): T {
    const p = this.x.tinyasr_alloc!(data.byteLength);
    new Uint8Array(this.x.memory.buffer).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), p);
    try { return use(p, data.length); } finally { this.x.tinyasr_dealloc!(p, data.byteLength); }
  }

  /** How likely each of our languages is, best first; `foreign`: another language, when that is clear. */
  detect(audio: Float32Array): { ranked: Array<[lang: string, p: number]>; foreign?: string } {
    const x = this.x;
    const lid = this.lend(readFileSync(join(this.dir, 'tinylid.bin')), (p, n) => x.tinylid_load!(p, n));
    if (!lid) throw new Error('tinylid.bin is damaged');
    this.lend(this.vad, (p, n) => x.tinylid_set_vad!(lid, p, n));
    const names = Array.from({ length: x.tinylid_num_languages!(lid) }, (_, i) => this.text(x.tinylid_language!(lid, i)));
    const read = (p: number) => Array.from(new Float32Array(x.memory.buffer, p, names.length));
    const [all, ours] = this.lend(new Float32Array(names.length), out => {
      // Only the speech counts, not the pauses and the noise around it.
      this.lend(audio, (p, n) => this.lend(new Float32Array(n), speech => {
        const heard = Number(x.tinylid_speech!(lid, p, n, speech));
        x.tinylid_predict!(lid, speech, Math.min(Math.max(heard, 0), 30 * RATE), RATE, 0, out);
      }));
      const every = read(out);
      this.lend(Buffer.from(`${Object.keys(PACK).join(',')}\0`), p => x.tinylid_restrict!(lid, out, p, out));
      return [every, read(out)];
    });
    x.tinylid_free!(lid);
    const ranked = Object.keys(PACK).map((l): [string, number] => [l, ours[names.indexOf(l)] ?? 0]).sort((a, b) => b[1] - a[1]);
    const most = Math.max(...all);
    // Close relatives (Ukrainian for Russian) count as ours: see tinylid_restrict.
    return { ranked, foreign: most >= SURE && ranked[0]![1] < SURE ? names[all.indexOf(most)] : undefined };
  }

  private model(pack: string): number {
    let m = this.models.get(pack);
    if (m) return m;
    const x = this.x;
    m = this.lend(new Uint8Array(256), err => {
      const loaded = this.lend(readFileSync(join(this.dir, `${pack}.tzf`)), (a, an) => this.lend(this.vad, (v, vn) => x.tinyasr_load!(a, an, v, vn, err, 256)));
      if (!loaded) throw new Error(`${pack}.tzf: ${this.text(err) || 'could not load'}`);
      return loaded;
    });
    this.models.set(pack, m);
    return m;
  }

  /** Recognize audio that arrives in parts; each finished sentence is a segment. */
  async recognize(parts: AsyncIterable<Float32Array> | Iterable<Float32Array>, lang: string): Promise<Segment[]> {
    const x = this.x;
    const m = this.model(PACK[lang]!);
    const file = this.lend(Buffer.from(`${lang}\0`), p => x.tinyasr_file_new!(m, p, 0));
    const out: Segment[] = [];
    const collect = () => {
      for (let p; (p = x.tinyasr_file_next!(file));) {
        const words = JSON.parse(this.text(p)) as Array<{ text: string; start: number; join?: boolean }>;
        const text = words.map(w => (w.join ? '' : ' ') + w.text).join('').trim();
        if (text) out.push({ start: words[0]!.start, text });
      }
    };
    for await (const part of parts) {
      for (let i = 0; i < part.length; i += CHUNK) {
        this.lend(part.subarray(i, i + CHUNK), (p, n) => x.tinyasr_file_push!(file, p, n));
        collect();
      }
    }
    x.tinyasr_file_finish!(file);
    collect();
    x.tinyasr_file_free!(file);
    return out;
  }
}

/** Any audio file → 16 kHz mono samples. Only audio containers: a playlist could name other files on the server. */
async function* samples(path: string): AsyncGenerator<Float32Array> {
  const ff = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error',
    '-format_whitelist', 'ogg,mov,mp4,m4a,mp3,wav,flac,aac,amr,matroska,webm,caf,asf,aiff',
    '-i', path, '-vn', '-ar', String(RATE), '-ac', '1', '-f', 'f32le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let problem = '';
  ff.stderr.on('data', d => { problem = (problem + d).slice(-300); });
  const exit = new Promise<number | null>((ok, fail) => { ff.on('error', fail); ff.on('close', ok); });
  exit.catch(() => { /* awaited below */ });
  let rest = Buffer.alloc(0);
  for await (const d of ff.stdout) {
    const buf = Buffer.concat([rest, d as Buffer]);
    const whole = buf.length - buf.length % 4;
    // slice() copies: samples must start at a multiple of 4.
    yield new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + whole));
    rest = buf.subarray(whole);
  }
  if (await exit !== 0) throw new Error(`ffmpeg: ${problem.trim() || 'failed'}`);
}

export async function speechToText(dir: string, path: string): Promise<SttResult> {
  const audio = samples(path);
  const first: Float32Array[] = [];
  let heard = 0, more = true;
  while (more && heard < HEAD) {
    const r = await audio.next();
    if (r.done) more = false;
    else { first.push(r.value); heard += r.value.length; }
  }
  const head = new Float32Array(heard);
  let at = 0;
  for (const f of first.splice(0)) { head.set(f, at); at += f.length; }

  const rec = new Recognizer(dir);
  const { ranked, foreign } = rec.detect(head);
  if (foreign) {
    await audio.return(undefined);
    return { unsupported: foreign };
  }
  let [lang, p] = ranked[0]!;
  if (p < SURE) {
    // A short note: German is often missed, but the German model writes
    // nothing for the other two languages.
    const german = await rec.recognize([head.subarray(0, 30 * RATE)], 'de');
    if (german.length && !more && heard <= 30 * RATE) return { segments: german };
    lang = german.length ? 'de' : ranked.find(([l]) => l !== 'de')![0];
  }
  return { segments: await rec.recognize((async function* () { yield head; if (more) yield* audio; })(), lang) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The bot, and what it is running for the owner, go first.
  try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: same priority */ }
  speechToText(process.argv[2]!, process.argv[3]!).then(r => process.stdout.write(JSON.stringify(r)), err => {
    process.stderr.write(String((err as Error).message));
    process.exitCode = 1;
  });
}
