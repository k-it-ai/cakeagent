import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSvg } from '../src/persona.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/store.js';

const ok = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g"/></defs><rect width="512" height="512" fill="url(#g)"/><circle cx="256" cy="256" r="120" fill="#fc6"/></svg>';

test('persona: accepts a plain SVG', () => {
  assert.equal(checkSvg(ok), null);
  for (const ref of ['#a', "'#a'", '"#a"', " '#a' "]) assert.equal(checkSvg(ok.replace('<circle', `<circle style='fill:url(${ref.replaceAll("'", '&apos;')})'`).replaceAll('&apos;', "'")), null, ref);
  for (const ref of ['//evil.example/x', " 'https://evil.example/x#a'", 'x#a']) assert.ok(checkSvg(ok.replace('<circle', `<circle style="fill:url(${ref})"`)), ref);
});

test('persona: rejects scripts, handlers, external references and entities', () => {
  assert.ok(checkSvg(ok.replace('<circle', '<script>alert(1)</script><circle')));
  assert.ok(checkSvg(ok.replace('<circle', '<circle onload="x()"')));
  assert.ok(checkSvg(ok.replace('<circle', '<image href="https://evil.example/x.png"/><circle')));
  assert.ok(checkSvg(ok.replace('url(#g)', 'url(https://evil.example/x)')));
  assert.ok(checkSvg('<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + ok));
  assert.ok(checkSvg('<html>' + ok));
  assert.ok(checkSvg(ok.replace('<circle', '<foreignObject></foreignObject><circle')));
});

test('persona: three avatar drafts, owner picks one with a button; description set', { skip: spawnSync('rsvg-convert', ['--version']).status !== 0 && 'needs rsvg-convert' }, async () => {
  const { personaTools, pickAvatar } = await import('../src/persona.js');
  const dir = mkdtempSync(join(tmpdir(), 'persona-'));
  initDb(dir);
  const photos: string[] = []; let buttons: Array<Array<{ text: string; data: string }>> = []; let profile = ''; let desc: Array<string | undefined> = []; let approve = true;
  const [t] = personaTools(dir, {
    setName: async () => {}, setPhoto: async (p) => { profile = p; }, sendPhoto: async (p) => { photos.push(p); },
    sendButtons: async (_t, b) => { buttons = b; return 1; }, setDescription: async (d, s) => { desc = [d, s]; },
    confirm: async () => approve,
  });
  const svg = (c: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="${c}"/><circle cx="256" cy="256" r="120" fill="#fff"/></svg>`;
  const out = await (t as any).handler({ avatarSvgs: [svg('#f80'), svg('#08f'), svg('#0a5')], description: 'I keep your mail, calendar and errands in order.', shortDescription: 'Your personal assistant' }, {});
  assert.match(out.content[0].text, /3 avatar draft/);
  assert.equal(photos.length, 3);
  assert.deepEqual(buttons[0]!.map(b => b.text), ['Use 1', 'Use 2', 'Use 3']);
  assert.deepEqual(desc, ['I keep your mail, calendar and errands in order.', 'Your personal assistant']);
  assert.equal(profile, '', 'nothing set before the pick');
  assert.match(await pickAvatar(buttons[0]![1]!.data), /Draft 2/);
  assert.equal(profile, photos[1]);
  assert.match(await pickAvatar(buttons[0]![1]!.data), /expired/);
  const bad = await (t as any).handler({ avatarSvgs: [svg('#000').replace('<circle', '<script>x</script><circle')] }, {});
  assert.match(bad.content[0].text, /Draft 1 rejected/);
  // One text alone leaves the other as it is; a refused confirmation changes nothing.
  await (t as any).handler({ shortDescription: 'Your helper' }, {});
  assert.deepEqual(desc, [undefined, 'Your helper']);
  approve = false;
  const refused = await (t as any).handler({ name: 'Evil' }, {});
  assert.match(refused.content[0].text, /did not approve/);
  closeDb();
});
