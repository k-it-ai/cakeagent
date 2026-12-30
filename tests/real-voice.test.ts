// Real audio: speech recognition with the real model (installed by `sudo bash
// setup.sh voice`, or a folder named in $SPEECH_DIR), and the TTS pipeline with
// a stand-in edge-tts that records its arguments (the real one needs
// Microsoft's speech service).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS } from '../src/types.js';
import { SPEECH_FILES } from '../src/stt.js';
import { synthesizeSpeech, transcribeAudio, voiceReady } from '../src/voice.js';

const dir = mkdtempSync(join(tmpdir(), 'cake-real-voice-'));
// Its own temp folder: other test files record voice at the same time.
process.env.TMPDIR = dir;
const noFfmpeg = spawnSync('ffmpeg', ['-version']).error ? 'ffmpeg not installed' : false;
const voiceDirs = () => readdirSync(tmpdir()).filter(n => n.startsWith('cakeagent-voice-'));

test('voice: a reply is spoken through edge-tts + ffmpeg into Telegram OGG/Opus; a leading "-" stays text', { skip: noFfmpeg }, async () => {
  const fake = join(dir, 'edge-tts');
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$@" > "${join(dir, 'args.txt')}"
prev=""; for a in "$@"; do [ "$prev" = "--write-media" ] && out="$a"; prev="$a"; done
exec ffmpeg -loglevel error -f lavfi -i sine=frequency=440:duration=1 -y "$out"
`);
  chmodSync(fake, 0o755);
  process.env.EDGE_TTS_BIN = fake;
  const before = voiceDirs().length;
  const ogg = await synthesizeSpeech('-5 °C today. Take a coat.', { ...DEFAULT_SETTINGS, voiceTtsVoice: 'de-DE-KatjaNeural' });
  assert.ok(ogg && ogg.subarray(0, 4).toString() === 'OggS', 'an Ogg file');
  assert.match(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', '-i', 'pipe:0'], { input: ogg }).toString(), /opus/);
  const args = readFileSync(join(dir, 'args.txt'), 'utf-8').split('\n');
  assert.ok(args.includes('--voice=de-DE-KatjaNeural'));
  assert.ok(args.includes('--text=-5 °C today. Take a coat.'));
  assert.equal(voiceDirs().length, before, 'temp folder removed');
});

const speech = process.env.SPEECH_DIR || '/opt/cakeagent-speech';
const noModel = noFfmpeg || (SPEECH_FILES.every(f => existsSync(join(speech, f))) ? false : 'speech model not installed (setup.sh voice)');
const note = (name: string) => readFileSync(new URL(`./fixtures/speech/${name}.ogg`, import.meta.url));
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-loglevel', 'error', ...args, '-c:a', 'libopus', '-f', 'ogg', 'pipe:1'], { maxBuffer: 1e8 });
const heard = async (audio: Buffer, opts = {}) => {
  const r = await transcribeAudio(audio, opts);
  return 'text' in r ? r.text : `PROBLEM ${r.problem}`;
};

test('voice: English, German and Russian notes are each understood in their own language', { skip: noModel }, async () => {
  assert.equal((await voiceReady()).stt, true);
  const before = voiceDirs().length;
  assert.match(await heard(note('en')), /dinosaurs because they have feathers/i);
  assert.match(await heard(note('de')), /Orte zum Shoppen in ganz Marokko/i);
  assert.match(await heard(note('ru')), /сообщается о белом дыме, идущем от завода/i);
  // Two seconds are enough.
  assert.match(await heard(ff('-ss', '2.5', '-t', '2.5', '-i', new URL('./fixtures/speech/de.ogg', import.meta.url).pathname)), /Marokko|Shoppen/i);
  assert.equal(voiceDirs().length, before, 'temp folders removed');
});

test('voice: silence, a broken file and a playlist end in words for the owner', { skip: noModel }, async () => {
  assert.match(await heard(ff('-f', 'lavfi', '-t', '3', '-i', 'anullsrc=r=48000:cl=mono')), /^PROBLEM I could not make out any words/);
  assert.match(await heard(Buffer.from('not audio')), /^PROBLEM The speech recognition failed/);
  // ffmpeg would open the files a playlist names.
  const wav = join(dir, 'secret.wav');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', new URL('./fixtures/speech/en.ogg', import.meta.url).pathname, wav]);
  assert.match(await heard(Buffer.from(`ffconcat version 1.0\nfile '${wav}'\n`)), /^PROBLEM The speech recognition failed/);
});

test('voice: a recording longer than the part that decides the language comes back whole, with timestamps', { skip: noModel }, async () => {
  const en = new URL('./fixtures/speech/en.ogg', import.meta.url).pathname;
  const text = await heard(ff('-stream_loop', '21', '-i', en, '-t', '95'), { long: true });
  assert.match(text, /^\[00:0\d\] /);
  assert.match(text, /\n\[01:\d\d\] /);
  assert.ok((text.match(/dinosaurs/gi) ?? []).length >= 18, `${text.length} characters: ${text.slice(-200)}`);
});
