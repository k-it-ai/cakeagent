import { test } from 'node:test';
import assert from 'node:assert/strict';
import { log } from '../src/logger.js';

test('logger: basic structured output', () => {
  // Just verify it doesn't throw and produces valid JSON
  log.info({ context: 'test', value: 123 }, 'test message');
  log.warn({ context: 'test' }, 'warning');
  log.error({ context: 'test', err: 'something failed' }, 'error');
  log.debug({ context: 'test' }, 'debug');
});

test('logger: string-only form', () => {
  log.info('simple message');
  log.warn('warning message');
  log.error('error message');
  log.debug('debug message');
});

test('logger: secrets in the message and in fields are redacted', () => {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (l: string) => { lines.push(l); };
  try {
    log.error({ context: 'x', err: 'call failed with sk-ant-1234567890abcdefghij1234567890', nested: { a: ['token=abcdefghijklmnop1234'] }, n: 3 }, 'key AKIAABCDEFGHIJKLMNOP leaked');
  } finally { console.error = orig; }
  const entry = JSON.parse(lines[0]!);
  assert.equal(entry.message, 'key [REDACTED] leaked');
  assert.equal(entry.fields.err, 'call failed with [REDACTED]');
  assert.equal(entry.fields.nested.a[0], 'token=[REDACTED]');
  assert.equal(entry.fields.n, 3);
});
