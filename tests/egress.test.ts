// Browser egress filter (container/egress-proxy.mjs): no home network, no host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
// @ts-expect-error plain JS module shipped into the browser image
import { createProxy, isBlocked } from '../container/egress-proxy.mjs';
import { CHROME_ARGS } from '../src/browser.js';

test('egress: private, host and reserved addresses are blocked', () => {
  for (const a of ['10.0.0.1', '172.16.5.4', '192.168.178.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255']) {
    assert.equal(isBlocked(a, 4), true, a);
  }
  for (const a of ['::1', '::', 'fe80::1', 'fd12:3456::1', '::ffff:192.168.1.1', '::ffff:7f00:1', '64:ff9b::a00:1', '2002:c0a8:101::1', '2001:0:4136:e378::1', 'ff02::1']) {
    assert.equal(isBlocked(a, 6), true, a);
  }
  for (const [a, f] of [['1.1.1.1', 4], ['93.184.216.34', 4], ['2606:4700:4700::1111', 6], ['::ffff:1.1.1.1', 6]] as const) {
    assert.equal(isBlocked(a, f), false, a);
  }
});

test('egress: proxy refuses tunnels and requests to the host and the LAN', async () => {
  const proxy = createProxy().listen(0, '127.0.0.1');
  await new Promise(r => proxy.once('listening', r));
  const port = (proxy.address() as AddressInfo).port;
  const connect = (target: string) => new Promise<string>((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = '';
    s.on('data', d => { buf += d; });
    s.on('close', () => resolve(buf.split('\r\n')[0]));
    s.on('error', () => resolve(buf.split('\r\n')[0]));
  });
  const get = (url: string) => new Promise<number>((resolve) => {
    http.get({ host: '127.0.0.1', port, path: url, headers: { host: new URL(url).host } }, r => { r.resume(); resolve(r.statusCode ?? 0); })
      .on('error', () => resolve(0));
  });
  try {
    for (const t of ['127.0.0.1:22', 'localhost:443', '[::1]:443', '192.168.1.1:443', '10.0.0.1:8006', '169.254.169.254:80']) {
      assert.match(await connect(t), /403/, t);
    }
    assert.match(await connect('no-port'), /400/);
    assert.equal(await get('http://192.168.1.1/'), 403);
    assert.equal(await get('http://localhost:631/'), 403);
    assert.equal(await get('http://[fe80::1]/'), 403);
    assert.equal(await get('ftp://example.com/'), 403);
  } finally {
    proxy.close();
  }
});

test('egress: Chromium is pointed at the filter, loopback included', () => {
  assert.match(CHROME_ARGS, /--proxy-server=http:\/\/127\.0\.0\.1:3128/);
  assert.match(CHROME_ARGS, /--proxy-bypass-list=<-loopback>/);
  assert.match(CHROME_ARGS, /disable_non_proxied_udp/);
});

test('browser image refresh: outdated now, otherwise weekly at night', async () => {
  const { refreshDue } = await import('../src/browser.js');
  const day = new Date('2026-12-13T14:00:00');
  const night = new Date('2026-12-13T04:00:00');
  assert.equal(refreshDue(day, Date.now(), true), true);
  assert.equal(refreshDue(night, night.getTime() - 2 * 86400_000, false), false);
  assert.equal(refreshDue(night, night.getTime() - 8 * 86400_000, false), true);
  assert.equal(refreshDue(day, day.getTime() - 8 * 86400_000, false), false);
  assert.equal(refreshDue(night, null, false), true);
  // A failed build waits a day, an outdated image too.
  assert.equal(refreshDue(day, Date.now(), true, day.getTime() + 3600_000), false);
  assert.equal(refreshDue(day, Date.now(), true, day.getTime() - 1), true);
});

test('egress: the server\'s own public addresses are blocked too', async () => {
  const { spawnSync } = await import('node:child_process');
  const { join } = await import('node:path');
  const { runArgs } = await import('../src/browser.js');
  assert.ok(runArgs().some(a => a.startsWith('EGRESS_BLOCK=')));
  const mod = join(process.cwd(), 'container', 'egress-proxy.mjs');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { isBlocked } = await import(${JSON.stringify(mod)}); console.log(isBlocked('8.8.4.4', 4), isBlocked('2001:4860::8844', 6), isBlocked('1.1.1.1', 4));`],
  { env: { ...process.env, EGRESS_BLOCK: '8.8.4.4,2001:4860::8844,not-an-ip' }, encoding: 'utf-8' });
  assert.equal(r.stdout.trim(), 'true true false', r.stderr);
});
