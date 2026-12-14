// Real audio: ffmpeg conversion, whisper.cpp transcription (when
// $WHISPER_CLI_TEST and $WHISPER_MODEL_TEST point at a binary and a ggml
// model), and the TTS pipeline with a stand-in edge-tts that records its
// arguments (the real one needs Microsoft's speech service).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DEFAULT_SETTINGS } from '../src/types.js';

// voice.ts reads the whisper path once, when it is loaded.
const whisper = process.env.WHISPER_CLI_TEST, model = process.env.WHISPER_MODEL_TEST;
if (whisper) process.env.WHISPER_CLI = whisper;
const dir = mkdtempSync(join(tmpdir(), 'cake-real-voice-'));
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
  const { synthesizeSpeech } = await import('../src/voice.js');
  const before = voiceDirs().length;
  const ogg = await synthesizeSpeech('-5 °C today. Take a coat.', { ...DEFAULT_SETTINGS, voiceTtsVoice: 'de-DE-KatjaNeural' });
  assert.ok(ogg && ogg.subarray(0, 4).toString() === 'OggS', 'an Ogg file');
  assert.match(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', '-i', 'pipe:0'], { input: ogg }).toString(), /opus/);
  const args = readFileSync(join(dir, 'args.txt'), 'utf-8').split('\n');
  assert.ok(args.includes('--voice=de-DE-KatjaNeural'));
  assert.ok(args.includes('--text=-5 °C today. Take a coat.'));
  assert.equal(voiceDirs().length, before, 'temp folder removed');
});

const noWhisper = noFfmpeg || (!whisper || !model || !existsSync(whisper) || !existsSync(model) ? 'set WHISPER_CLI_TEST and WHISPER_MODEL_TEST' : false)
  || (spawnSync('espeak-ng', ['--version']).error ? 'espeak-ng not installed (makes the test voice)' : false);

test('voice: a spoken voice note is transcribed by whisper.cpp', { skip: noWhisper }, async () => {
  const { initVoice, transcribeAudio, checkVoiceDeps } = await import('../src/voice.js');
  mkdirSync(join(dir, 'models'), { recursive: true });
  const name = basename(model!).replace(/^ggml-|\.bin$/g, '');
  copyFileSync(model!, join(dir, 'models', `ggml-${name}.bin`));
  initVoice(dir);
  const settings = { ...DEFAULT_SETTINGS, voiceSttModel: name };
  const deps = await checkVoiceDeps(settings);
  assert.equal(deps.stt, true, deps.missing.join(', '));

  const wav = join(dir, 'note.wav'), ogg = join(dir, 'note.ogg');
  execFileSync('espeak-ng', ['-w', wav, 'Remind me to call the landlord on Friday.']);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', wav, '-c:a', 'libopus', ogg]);
  const before = voiceDirs().length;
  const text = await transcribeAudio(readFileSync(ogg), settings);
  // The tiny model on a robot voice gets the gist, not every word.
  assert.match((text ?? '').toLowerCase(), /remind me to call/);
  assert.match((text ?? '').toLowerCase(), /friday/);
  const long = await transcribeAudio(readFileSync(ogg), settings, { long: true });
  assert.match(long ?? '', /^\[00:00\] /, 'recordings get timestamps');
  assert.equal(voiceDirs().length, before, 'temp folders removed');
});
