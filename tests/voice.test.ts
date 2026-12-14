import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcriptText } from '../src/voice.js';

const seg = (from: number, text: string) => ({ text, offsets: { from } });

test('voice: short messages are one line of text', () => {
  assert.equal(transcriptText({ transcription: [seg(0, ' Hello'), seg(1500, ' world. ')] }), 'Hello world.');
  assert.equal(transcriptText({}), '');
});

test('voice: recordings get a timestamp about every minute', () => {
  const segs = [seg(0, ' Welcome.'), seg(30_000, ' Agenda first.'), seg(61_000, ' Budget is fine.'), seg(95_000, ' Anna sends the plan.'),
    seg(3_725_000, ' Thanks all.')];
  assert.equal(transcriptText({ transcription: segs }, true),
    '[00:00] Welcome. Agenda first.\n[01:01] Budget is fine. Anna sends the plan.\n[1:02:05] Thanks all.');
  const long = transcriptText({ transcription: [seg(3_725_000, ' x'), seg(3_800_000, ' y')] }, true);
  assert.equal(long, '[1:02:05] x\n[1:03:20] y');
});
