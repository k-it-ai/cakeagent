// Egress filter for the browser container: Chromium sends every request here
// (--proxy-server, loopback included), and this proxy refuses anything that
// resolves to the home network, the host, or another private/reserved range.
// Each name is resolved once and the connection goes to that address, so a
// DNS answer cannot change between the check and the connect (rebinding).
// Plain Node, no dependencies. Listens on the container's own loopback only.

import http from 'node:http';
import net from 'node:net';
import { pipeline } from 'node:stream';
import { lookup } from 'node:dns/promises';

const PORT = 3128;
const blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked.addSubnet(a, p, 'ipv6');
// The server's own public addresses (passed in at start): services it serves
// on them, such as an admin page, are as off-limits as its loopback.
for (const a of (process.env.EGRESS_BLOCK ?? '').split(',').filter(Boolean)) {
  if (net.isIP(a)) blocked.addAddress(a, net.isIP(a) === 6 ? 'ipv6' : 'ipv4');
}

export function isBlocked(address, family) {
  if (family === 6) {
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible forms: check the IPv4.
    const m = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (m) return blocked.check(m[1], 'ipv4');
    if (/^::ffff:/i.test(address)) return true;
    return blocked.check(address, 'ipv6');
  }
  return blocked.check(address, 'ipv4');
}

/** One allowed address for host, or an Error saying why not. */
export async function resolveAllowed(host) {
  const name = host.replace(/^\[|\]$/g, '');
  let addrs;
  try { addrs = await lookup(name, { all: true, verbatim: true }); }
  catch { return new Error(`cannot resolve ${name}`); }
  if (!addrs.length) return new Error(`cannot resolve ${name}`);
  // Any private answer refuses the whole name: no picking the public one of
  // a mixed set that the next lookup might order differently.
  if (addrs.some(a => isBlocked(a.address, a.family))) return new Error(`${name} is on a private network`);
  return addrs[0];
}

function refuse(res, why) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'connection': 'close' });
  res.end(`Blocked by CakeAgent: ${why}. The browser cannot reach the home network or the server itself.\n`);
}

export function createProxy() {
  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url); } catch { return refuse(res, 'not a proxy request'); }
    if (url.protocol !== 'http:') return refuse(res, `${url.protocol} is not allowed`);
    const target = await resolveAllowed(url.hostname);
    if (target instanceof Error) return refuse(res, target.message);
    const headers = { ...req.headers };
    delete headers['proxy-connection']; delete headers['proxy-authorization'];
    const up = http.request({
      host: url.hostname, port: url.port || 80, path: url.pathname + url.search, method: req.method, headers,
      lookup: (_h, o, cb) => o && o.all ? cb(null, [target]) : cb(null, target.address, target.family),
    }, (r) => { res.writeHead(r.statusCode ?? 502, r.rawHeaders); pipeline(r, res, () => {}); });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on('connect', async (req, sock, head) => {
    sock.on('error', () => {});
    const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? '');
    const port = m ? Number(m[2]) : 0;
    if (!m || port < 1 || port > 65535) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    const target = await resolveAllowed(m[1]);
    if (target instanceof Error) {
      sock.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nBlocked by CakeAgent: ${target.message}.\n`);
      return;
    }
    const up = net.connect({ host: target.address, port, family: target.family }, () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(sock); sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('close', () => up.destroy());
  });
  return server;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  createProxy().listen(PORT, '127.0.0.1');
}
