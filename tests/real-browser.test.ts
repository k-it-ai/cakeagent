// The browser container for real: started with runArgs(), Chromium driven by
// agent-browser with CHROME_ARGS, the egress filter asked for private targets.
// Opt-in (BROWSER_TEST=1) and needs the built image: it uses the production
// container name, so it must never run beside a live bot (npm test runs
// during /update).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, initDb } from '../src/store.js';
import { initVault } from '../src/vault.js';
import { createRunState } from '../src/types.js';
import { CHROME_ARGS, IMAGE, IMAGE_VERSION, browserTools, ownField, runArgs, stopBrowser } from '../src/browser.js';

const podman = (args: string[], timeout = 120_000) =>
  execFileSync('podman', args, { encoding: 'utf-8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });

function imageReady(): boolean {
  try {
    return Number(podman(['image', 'inspect', '--format', '{{index .Config.Labels "cakeagent.browser.version"}}', IMAGE]).trim()) >= IMAGE_VERSION;
  } catch { return false; }
}

const skip = process.env.BROWSER_TEST !== '1' ? 'set BROWSER_TEST=1 (uses the production container name)'
  : !imageReady() ? 'browser image not built' : false;

const PROBE = `
import http from 'node:http';
const ask = (opts) => new Promise((r) => {
  const req = http.request({ host: '127.0.0.1', port: 3128, timeout: 8000, ...opts });
  req.on('response', (res) => { res.resume(); r(res.statusCode); });
  req.on('connect', (res) => r(res.statusCode));
  req.on('timeout', () => { req.destroy(); r('timeout'); });
  req.on('error', (e) => r(e.code));
  req.end();
});
// Right after the start the filter may not listen yet (nothing gets through then either).
for (let i = 0; i < 40 && await ask({ path: 'http://127.0.0.1/' }) === 'ECONNREFUSED'; i++) await new Promise((r) => setTimeout(r, 250));
const out = {};
for (const t of ['http://192.168.1.1/', 'http://10.0.2.2/', 'http://169.254.169.254/', 'http://127.0.0.1:3128/', 'http://[::1]/', 'http://[::ffff:7f00:1]/', 'http://localhost/', 'http://0x7f000001/', 'http://2130706433/'])
  out[t] = await ask({ path: t });
for (const t of ['192.168.1.1:443', '10.0.2.2:22', 'localhost:443', '[::1]:443'])
  out['CONNECT ' + t] = await ask({ method: 'CONNECT', path: t });
console.log(JSON.stringify(out));
`;

test('browser container: starts locked down, Chromium works, private targets are refused', { skip, timeout: 300_000 }, async () => {
  podman(['rm', '-f', '-t', '2', 'cakeagent-browser']);
  podman(runArgs());
  try {
    const sh = (cmd: string) => podman(['exec', 'cakeagent-browser', 'sh', '-c', cmd]);
    assert.match(sh('grep -E "CapEff|NoNewPrivs" /proc/self/status'), /CapEff:\s+0+\n[\s\S]*NoNewPrivs:\s+1/);
    assert.match(sh('id -u'), /^1001/);
    assert.match(sh('touch /usr/x 2>&1 || true'), /Read-only/);
    assert.equal(sh('touch /home/browser/x && echo ok').trim(), 'ok');

    const results = JSON.parse(podman(['exec', 'cakeagent-browser', 'node', '--input-type=module', '-e', PROBE]));
    for (const [target, status] of Object.entries(results)) assert.equal(status, 403, target);

    const ab = (...args: string[]) => podman(['exec', 'cakeagent-browser', 'agent-browser', '--args', CHROME_ARGS, ...args]);
    ab('open', 'data:text/html,<title>T</title><h1>Hello CakeAgent</h1><input name=q placeholder=Search>');
    assert.match(ab('snapshot', '-i'), /heading "Hello CakeAgent"[\s\S]*textbox "Search"/);
    ab('screenshot', '/tmp/shot.png');
    assert.match(sh('head -c 4 /tmp/shot.png | od -An -c'), /P\s+N\s+G/);
    // Fields of the page itself, also in its own frames and shadow roots, take
    // a password; a field in another site's frame does not.
    const page = `<input type=password aria-label=OWN><iframe src="data:text/html,<input type=password aria-label=FOREIGN>"></iframe>` +
      `<iframe srcdoc="<input type=password aria-label=SAME>"></iframe><div id=h></div>` +
      `<script>h.attachShadow({mode:'open'}).innerHTML='<input type=password aria-label=SHADOW>'</script>`;
    ab('open', `data:text/html,${encodeURIComponent(page)}`);
    const refs = Object.fromEntries([...ab('snapshot', '-i').matchAll(/textbox "([A-Z]+)".*?ref=(e\d+)/g)].map(m => [m[1], `@${m[2]}`]));
    assert.deepEqual(Object.keys(refs).sort(), ['FOREIGN', 'OWN', 'SAME', 'SHADOW']);
    assert.equal(await ownField('@e99999'), false, 'no such field');
    for (const [name, ref] of Object.entries(refs)) assert.equal(await ownField(ref), name !== 'FOREIGN', name);
    // When the service's memory limit is reached, web pages go before the bot (0).
    const adj = sh('for p in /proc/[0-9]*; do grep -qa -- --type=[r]enderer $p/cmdline 2>/dev/null && cat $p/oom_score_adj; done; true').trim().split('\n').map(Number);
    assert.ok(adj.length > 0 && adj.every(n => n > 0), String(adj));
    // No PDF viewer: browse tells the agent to download the file instead.
    sh('printf "%%PDF-1.4\\n%%%%EOF" > /tmp/a.pdf');
    assert.throws(() => ab('open', 'file:///tmp/a.pdf'), /net::ERR_ABORTED/);
    // …with download, the one way a file comes out: a link here, and one that opens a new tab.
    const dir = mkdtempSync(join(tmpdir(), 'cakeagent-pdf-'));
    initDb(dir); initVault(dir);
    try {
      const blob = `window.open(window.URL.createObjectURL(new Blob(['%PDF-1.4 second'],{type:'application/pdf'})))`;
      ab('open', `data:text/html,${encodeURIComponent(`<a download="x.sh" href="data:application/pdf,%25PDF-1.4 first">ONE</a><button onclick="${blob}">TWO</button><a href="data:text/plain,no" download>THREE</a>`)}`);
      const links = Object.fromEntries([...ab('snapshot', '-i').matchAll(/"([A-Z]+)".*?ref=(e\d+)/g)].map(m => [m[1], m[2]]));
      const download = async (ref: string) => ((await browserTools(createRunState(), dir)[0]!.handler({ action: 'download', ref } as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
      for (const [name, body] of [['ONE', '%PDF-1.4 first'], ['TWO', '%PDF-1.4 second']]) {
        const path = /saved to (\S+\.pdf)/.exec(await download(links[name!]!))?.[1];
        assert.equal(readFileSync(path!, 'utf-8'), body, name);
      }
      assert.match(await download(links.THREE!), /not a PDF/);
      // Keys in the page's text, a field and a button never reach the model.
      const page = `<h1>Two-factor authentication</h1><p>Enter this key: <code>JBSW Y3DP EHPK 3PXP</code></p>` +
        `<input aria-label=KEY value=${'sk_live_'}4eC39HqLyjWDarjtT1zdp7dc><button>Copy ${'ghp_'}16C7e42F292c6912E7710c838347Ae178B4a</button>`;
      ab('open', `data:text/html,${encodeURIComponent(page)}`);
      const see = async (action: string) => ((await browserTools(createRunState(), dir)[0]!.handler({ action } as never, {})) as { content: Array<{ text: string }> }).content[0]!.text;
      const read = await see('read'), snapshot = await see('snapshot');
      assert.match(read, /Enter this key: \[hidden 2FA setup key \d+\]/);
      assert.match(snapshot, /textbox "KEY".*: \[hidden key \d+\][\s\S]*Copy \[hidden key \d+\]/);
      assert.doesNotMatch(read + snapshot, /JBSW|sk_live|ghp_/);
      assert.match(await see('screenshot'), /No screenshot/);
    } finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
    ab('open', 'http://192.168.1.1/');
    assert.match(ab('get', 'text', 'body'), /Blocked by CakeAgent/);
  } finally {
    await stopBrowser();
  }
});
