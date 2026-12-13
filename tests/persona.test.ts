import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSvg } from '../src/persona.js';

const ok = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g"/></defs><rect width="512" height="512" fill="url(#g)"/><circle cx="256" cy="256" r="120" fill="#fc6"/></svg>';

test('persona: accepts a plain SVG', () => { assert.equal(checkSvg(ok), null); });

test('persona: rejects scripts, handlers, external references and entities', () => {
  assert.ok(checkSvg(ok.replace('<circle', '<script>alert(1)</script><circle')));
  assert.ok(checkSvg(ok.replace('<circle', '<circle onload="x()"')));
  assert.ok(checkSvg(ok.replace('<circle', '<image href="https://evil.example/x.png"/><circle')));
  assert.ok(checkSvg(ok.replace('url(#g)', 'url(https://evil.example/x)')));
  assert.ok(checkSvg('<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + ok));
  assert.ok(checkSvg('<html>' + ok));
  assert.ok(checkSvg(ok.replace('<circle', '<foreignObject></foreignObject><circle')));
});
