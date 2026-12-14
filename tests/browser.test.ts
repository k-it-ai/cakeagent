import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeCard, runArgs, untrustedPage } from '../src/browser.js';

test('browser: card numbers are recognised (Luhn), ordinary numbers are not', () => {
  assert.ok(looksLikeCard('4111 1111 1111 1111'));
  assert.ok(looksLikeCard('my card 5555-5555-5555-4444 exp 12/29'));
  assert.ok(!looksLikeCard('4111 1111 1111 1112'));
  assert.ok(!looksLikeCard('+49 30 1234567'));
  assert.ok(!looksLikeCard('Flight LH 1234 on 2026-12-24'));
});

test('browser: container runs locked down', () => {
  const a = runArgs().join(' ');
  for (const flag of ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', 'allow_host_loopback=false', '--pids-limit=512', '--rm']) {
    assert.ok(a.includes(flag), flag);
  }
  assert.ok(!a.includes('-v ') && !a.includes('--volume') && !a.includes('--privileged'));
});

test('browser: page content is marked untrusted and capped', () => {
  const t = untrustedPage('x'.repeat(50_000));
  assert.match(t, /^\[UNTRUSTED WEB PAGE/);
  assert.ok(t.length < 21_000);
});

test('browser: hand-off answers are scrubbed from page output for 30 minutes', async () => {
  const { rememberHandoff, scrubValues } = await import('../src/browser.js');
  const { scrubSecrets } = await import('../src/secrets.js');
  rememberHandoff('12', 0);
  rememberHandoff('481516', 1000);
  assert.ok(!scrubValues(1000).includes('12'), 'too short to scrub safely');
  assert.equal(scrubSecrets('Your code 481516 was accepted', scrubValues(1000)), 'Your code [secret] was accepted');
  assert.ok(!scrubValues(1000 + 31 * 60_000).includes('481516'), 'expires');
});
