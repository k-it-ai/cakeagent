// Argument checks of the root helper (setup.sh). Every case here must be
// refused before any command runs; a refusal prints "Denied" and exits 1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const SETUP = resolve('setup.sh');

function helper(...args: string[]) {
  const r = spawnSync('bash', [SETUP, ...args], {
    env: { ...process.env, CAKEAGENT_HELPER_SELFTEST: '1', PATH: '/nonexistent' + ':' + process.env.PATH },
    encoding: 'utf-8',
    input: '',
    timeout: 10_000,
  });
  return { code: r.status, err: r.stderr };
}

const denied: string[][] = [
  // apt: options and local packages run code as root
  ['apt', 'update', '-o', 'APT::Update::Pre-Invoke::=/bin/sh'],
  ['apt-get', 'update', '-oAPT::Update::Pre-Invoke::=id'],
  ['apt', 'install', './evil.deb'],
  ['apt', 'install', '/opt/cakeagent/data/tmp/evil.deb'],
  ['apt', 'install', 'nginx', '-o', 'Dpkg::Pre-Invoke::=id'],
  ['apt', 'install', '--allow-unauthenticated', 'nginx'],
  ['apt', 'install', 'sudo'],
  ['apt', 'remove', 'openssh-server'],
  ['apt', 'install'],
  ['apt', 'download', 'nginx'],
  // systemctl: paths would load agent-written units
  ['systemctl', 'enable', '/opt/cakeagent/data/tmp/evil.service'],
  ['systemctl', 'link', '/tmp/evil.service'],
  ['systemctl', 'start', 'nginx', 'evil'],
  ['systemctl', 'stop', 'ssh'],
  ['systemctl', 'restart', 'cakeagent'],
  // jobs: fixed names only, one argument
  ['run-job', 'uninstall'],
  ['run-job', 'update', 'extra'],
  ['run-job', '../../tmp/x'],
  ['run-job'],
  ['systemctl', 'start', 'cakeagent-job@update.service'],
  ['systemctl', 'edit', 'nginx'],
  // iptables / firewall-cmd: --modprobe executes a program
  ['iptables', '--modprobe=/tmp/x', '-L'],
  ['ip6tables', '-F'],
  ['firewall-cmd', '--direct', '--passthrough', 'ipv4', '--modprobe=/tmp/x'],
  ['firewall-cmd', '--new-zone-from-file=/etc/shadow'],
  // nft: file loading echoes file content on parse errors
  ['nft', '-f', '/etc/shadow'],
  ['nft', 'flush', 'ruleset'],
  // fail2ban: action definitions run as root
  ['fail2ban-client', 'set', 'sshd', 'action', 'iptables', 'actionban', 'id'],
  ['fail2ban-client', 'stop'],
  ['fail2ban-client', 'unban', '--all'],
  // ufw
  ['ufw', 'disable'],
  ['ufw', 'allow', '22'],
  ['ufw', 'default', 'allow'],
];

for (const args of denied) {
  test(`helper refuses: ${args.join(' ')}`, () => {
    const r = helper(...args);
    assert.equal(r.code, 1, `exit code for ${args.join(' ')}: ${r.err}`);
    assert.match(r.err, /Denied/);
  });
}

test('helper: every root job runs without a terminal', async () => {
  const { readFileSync } = await import('node:fs');
  const { JOBS } = await import('../src/jobs.js');
  const src = readFileSync(new URL('../setup.sh', import.meta.url), 'utf-8');
  const ttyCheck = src.slice(0, src.indexOf('exec </dev/tty'));
  for (const job of ['job', ...JOBS]) {
    assert.ok(ttyCheck.includes(`[ "\${1:-}" != "${job}" ]`), `${job} must skip the tty redirect`);
  }
  // A failing job must still write its result (no bare RC=$? under set -e).
  assert.match(src, /< \/dev\/null \|\| RC=\$\?/);
});
