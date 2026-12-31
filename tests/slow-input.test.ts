import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import assert from 'node:assert/strict';
import { htmlToText, jsonIn, untrustedBlock } from '../src/security.js';
import { createHooks, findBashDeny } from '../src/hooks.js';
import { createRunState, INJECTION_PATTERNS } from '../src/types.js';
import { displayName } from '../src/connectors/mail.js';
import { showsKeys } from '../src/pagekeys.js';

// Outside text is read in the bot's own process, and the watchdog ends a bot
// that is busy for 60 s: no page, mail or command may take long to look at.
// Each of these took from several seconds to minutes.
const quick = <T>(what: string, fn: () => T): T => {
  const t = performance.now();
  const result = fn();
  const ms = performance.now() - t;
  assert.ok(ms < 5000, `${what}: ${Math.round(ms)} ms`);
  return result;
};

test('a hostile page or mail is read quickly', () => {
  const MB = 1024 * 1024;
  for (const part of ['<', '<!', '<!--', '<script ', '<script>', '<script></script', '<style>< /', '< ']) {
    quick(`page of ${part}`, () => htmlToText(part.repeat(2 * MB / part.length)));
    quick(`page of ${part} with an end`, () => htmlToText(part.repeat(2 * MB / part.length) + '>'));
  }
  // agent-browser hands over up to 2 MB.
  for (const part of ['a', '-', 'a-', 'a.', 'abcd ', 'ABCD ', 'abcd.', 'A2-/+', '1234-', 'a1b2c3d4-', 'otpauth://', 'https://', '2fa recovery ', 'backup code a1b2c3d4 ', 'a'.repeat(600) + '@']) {
    quick(`keys in ${part.slice(0, 20)}`, () => showsKeys('2fa recovery code\n' + part.repeat(2 * MB / part.length) + '@', true));
  }
  quick('fence', () => untrustedBlock('X', '[' + ' '.repeat(200_000)));
  quick('role', () => INJECTION_PATTERNS.some(p => p.test('\n'.repeat(200_000))));
  quick('sender', () => displayName('\t'.repeat(200_000) + 'x'));
  assert.equal(quick('answer', () => jsonIn('['.repeat(200_000), '[', ']')), '');
});

test('a hostile command is checked quickly', () => {
  const fill = (part: (i: number) => string) => { let s = ''; for (let i = 0; s.length < 19_900; i++) s += part(i); return s; };
  quick('open braces', () => findBashDeny(fill(() => '{;')));
  quick('the same folder', () => findBashDeny(fill(() => 'cd a;ls b;')));
  quick('the same wildcard', () => findBashDeny(fill(() => '/usr/*/* ')));
  quick('a row of stars', () => findBashDeny(`echo ${'*'.repeat(80)}!`));
  quick('stars and letters', () => findBashDeny(`ls /usr/bin/${'*a'.repeat(60)}!`));
  for (const part of ['[', '[:', '[.']) quick(`open sets ${part}`, () => findBashDeny(fill(() => part)));
  assert.equal(quick('many folders', () => findBashDeny(fill(i => `cd a${i};`)))?.source, 'glob-too-broad');
});

test('page text: broken and nested tags', () => {
  assert.equal(htmlToText('a<!-- <script> -->b<script>x<b></ SCRIPT >c'), 'a b c');
  assert.equal(htmlToText('a<!-- never closed <i>b</i>'), 'a b');
  assert.equal(htmlToText('a<script>never closed<i>b</i> 1 < 2'), 'a never closed b 1 < 2');
  assert.equal(htmlToText('<scripted>a</scripted>'), 'a');
  assert.equal(displayName('Anna <Home> <anna@example.com>'), 'Anna');
  assert.equal(displayName('a < b'), 'a < b');
});

test('braces with a separator inside are refused, others are not', () => {
  for (const cmd of ['{ls;pwd}', '}{a|b}', 'x {a} {b {c&d}']) assert.ok(findBashDeny(cmd), cmd);
  for (const cmd of ['ls {a,b}; pwd', "echo '{\"a\":1}' | jq .a", 'echo {a}; echo {b}']) assert.equal(findBashDeny(cmd), null, cmd);
});

test('wildcards are read the way bash reads them', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cakeagent-glob-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, '.env'), 'x');
  writeFileSync(join(dir, 'notes'), 'x');
  for (const p of ['.e?v', '.[e]nv', '.[!x]nv', '.[[:alpha:]]nv', '.[]e]nv', '.[z-a]nv', '.*e*n*v', '.**nv', '?en*']) assert.ok(findBashDeny(`cat ${dir}/${p}`), p);
  for (const p of ['n*s', '[n]otes', 'n[a-z]tes', 'no**es', '[!.]*']) assert.equal(findBashDeny(`cat ${dir}/${p}`), null, p);
});

test('a check that breaks refuses the tool', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cakeagent-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'ws'));
  const hooks = createHooks(createRunState(), join(dir, 'ws'), dir).PreToolUse;
  const ask = async (matcher: string, tool_name: string, tool_input: object) =>
    JSON.stringify(await hooks.find(h => h.matcher === matcher)!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name, tool_input, session_id: 's', transcript_path: '', cwd: dir } as unknown as HookInput));
  assert.match(await ask('^Bash$', 'Bash', { command: { not: 'text' } }), /"permissionDecision":"deny"/);
});
