import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const mod = resolve('src/watchdog.ts');

function run(body: string): Promise<{ signal: NodeJS.Signals | null; code: number | null; stderr: string }> {
  return new Promise(res => {
    const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `import { startWatchdog } from ${JSON.stringify(mod)};\n${body}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', d => { stderr += d; });
    p.on('exit', (code, signal) => res({ code, signal, stderr }));
  });
}

test('watchdog: a stalled main loop is killed', async () => {
  const r = await run('startWatchdog(600, 100); setTimeout(() => { const end = Date.now() + 10_000; while (Date.now() < end) {} }, 300);');
  assert.equal(r.signal, 'SIGKILL');
  assert.match(r.stderr, /Main loop stalled/);
});

test('watchdog: a healthy loop keeps running and can stop it', async () => {
  const r = await run('const stop = startWatchdog(600, 100); setTimeout(() => { stop(); }, 1500);');
  assert.equal(r.signal, null);
  assert.equal(r.code, 0);
});
