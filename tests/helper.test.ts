// Argument checks of the root helper (setup.sh). Every case here must be
// refused before any command runs; a refusal prints "Denied" and exits 1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const SETUP = resolve('setup.sh');

// Stand-ins for every wrapped tool: if a refusal ever regresses, the test
// fails without running the real command on this machine.
const STUBS = mkdtempSync(join(tmpdir(), 'helper-stubs-'));
for (const cmd of ['apt', 'apt-get', 'systemctl', 'nft', 'iptables', 'ip6tables', 'ufw', 'firewall-cmd', 'fail2ban-client', 'netfilter-persistent', 'certbot', 'sshd']) {
  writeFileSync(join(STUBS, cmd), '#!/bin/sh\necho "RAN $0 $*"\n', { mode: 0o755 });
}
writeFileSync(join(STUBS, 'apt-cache'), '#!/bin/sh\nprintf "sudo\\ng++\\npython3.12\\nopenssh-server\\n"\n', { mode: 0o755 });

function helper(...args: string[]) {
  const r = spawnSync('bash', [SETUP, ...args], {
    env: { ...process.env, CAKEAGENT_HELPER_SELFTEST: '1', PATH: STUBS + ':' + process.env.PATH },
    encoding: 'utf-8',
    input: '',
    timeout: 10_000,
  });
  return { code: r.status, err: r.stderr, out: r.stdout };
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
  // a name that does not exist is a pattern for apt
  ['apt', 'remove', 'sud.'],
  ['apt', 'install', 'openssh.server-'],
  ['apt', 'purge', 'su+do'],
  ['apt', 'download', 'nginx'],
  // systemctl: paths would load agent-written units
  ['systemctl', 'enable', '/opt/cakeagent/data/tmp/evil.service'],
  ['systemctl', 'link', '/tmp/evil.service'],
  ['systemctl', 'start', 'nginx', 'evil'],
  ['systemctl', 'stop', 'ssh'],
  ['systemctl', 'start', 'poweroff.target'],
  ['systemctl', 'start', 'emergency.service'],
  ['systemctl', 'restart', 'systemd-reboot.service'],
  ['systemctl', 'stop', 'systemd-networkd'],
  ['systemctl', 'stop', 'systemd-networkd.socket'],
  ['systemctl', 'mask', 'NetworkManager'],
  ['systemctl', 'restart', 'cakeagent'],
  // jobs: fixed names only, one argument
  ['run-job', 'uninstall'],
  ['run-job', 'update', 'extra'],
  ['run-job', 'update browser'],   // two names in one argument: not a substring match
  ['job', 'update browser'],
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
  ['nft', '-nf', '/etc/shadow'],
  ['nft', '-cf/etc/shadow'],
  ['nft', '--fil=/etc/shadow'],
  ['nft', '-ni'],
  ['nft', 'flush', 'ruleset'],
  ['nft', 'flush ruleset'],
  ['nft', '-a', 'flush', 'ruleset'],
  ['nft', 'add rule inet filter input accept; flush ruleset'],
  ['nft', 'delete table inet filter'],
  ['nft', 'destroy', 'table', 'inet', 'filter'],
  ['iptables', '-vF'],
  ['iptables', '-A', 'INPUT', '-p', 'tcp', '--dport', '22', '-j', 'DROP'],
  ['iptables', '-A', 'INPUT', '-p', 'tcp', '-m', 'multiport', '--dports', '20:30', '-j', 'DROP'],
  ['iptables', '-A', 'INPUT', '-p', 'tcp', '--dport=22', '-j', 'DROP'],
  ['iptables', '-A', 'INPUT', '-p', 'tcp', '--dpor', '22', '-j', 'DROP'],
  ['iptables', '-A', 'INPUT', '-p', 'tcp', '-m', 'multiport', '--ports', '80,22', '-j', 'DROP'],
  ['iptables', '--flu', 'INPUT'],
  ['iptables', '-vP', 'INPUT', 'ACCEPT'],
  ['iptables', '-P', 'INPUT', 'ACCEPT'],
  ['iptables', '-PINPUT', 'ACCEPT'],
  ['iptables', '--pol', 'INPUT', 'ACCEPT'],
  ['iptables', '--policy=INPUT', 'ACCEPT'],
  ['iptables', '-w', '-P', 'INPUT', '-v', 'ACCEPT'],
  // fail2ban: action definitions run as root
  ['fail2ban-client', 'set', 'sshd', 'action', 'iptables', 'actionban', 'id'],
  ['fail2ban-client', 'stop'],
  ['fail2ban-client', 'unban', '--all'],
  // certbot: hooks and path flags, also abbreviated or joined
  ['certbot', 'renew', '--pre-hook', 'id'],
  ['certbot', 'renew', '--pre-ho=id'],
  ['certbot', 'renew', '--deploy-h', 'id'],
  ['certbot', 'certonly', '--config-d', '/tmp/x'],
  ['certbot', 'certonly', '-nc', '/tmp/cli.ini'],
  ['certbot', 'certonly', '-c', '/tmp/cli.ini'],
  ['certbot', 'certonly', '--work-dir=/tmp/x'],
  ['certbot', 'certonly', '--wor', '/tmp/x'],
  ['certbot', 'certonly', '--log=/tmp/x'],
  // ufw
  ['ufw', 'disable'],
  ['ufw', 'allow', '22'],
  ['ufw', 'default', 'allow'],
  ['ufw', 'deny', 'ssh'],
  ['ufw', 'deny', 'OpenSSH'],
  ['ufw', 'deny', '20:30/tcp'],
  ['ufw', 'deny', 'proto', 'tcp', 'from', 'any', 'to', 'any', 'port', '21,22'],
  ['ufw', 'delete', '3'],
  ['firewall-cmd', '--set-default-zone=drop'],
  ['firewall-cmd', '--zone=drop', '--change-interface=eth0'],
  ['firewall-cmd', '--add-rich-rule=rule service name=ssh reject'],
  // values as the next argument, and abbreviated options
  ['firewall-cmd', '--permanent', '--remove-service', 'ssh'],
  ['firewall-cmd', '--remove-serv=ssh'],
  ['firewall-cmd', '--remove-port', '22/tcp'],
  ['firewall-cmd', '--set-default-zone', 'trusted'],
  ['certbot', 'renew', '--dep=id'],
  ['certbot', 'renew', '--pos', 'id'],
  ['iptables', '-M/tmp/x', '-L'],
  ['iptables', '-nM/tmp/x', '-L'],
  ['iptables', '--modp=/tmp/x', '-L'],
  ['systemctl', 'stop', 'ssh.service'],
  ['systemctl', 'mask', 'ssh.service'],
  ['systemctl', 'kill', 'networking'],
  ['systemctl', 'stop', 'firewalld'],
  ['systemctl', 'disable', 'fail2ban.service'],
  ['systemctl', 'mask', 'ufw'],
  ['nft', 'add', 'rule', 'inet', 'filter', 'input', 'tcp', 'dport', '22', 'drop'],
  ['nft', 'add rule inet filter input tcp dport { 80, 22 } drop'],
  ['nft', 'add rule inet filter input tcp dport {ssh} drop'],
  ['nft', 'add rule inet filter input tcp dport 20-30 drop'],
  ['nft', 'add', 'rule', 'inet', 'filter', 'input', 'tcp', 'dport', '20', '-', '30', 'drop'],
  ['nft', 'add rule inet filter input tcp dport < 1024 drop'],
  ['nft', 'add rule inet filter input tcp dport 0x16 drop'],
  ['nft', 'add rule inet filter input tcp dport 80 accept; add rule inet filter input tcp dport 22 drop'],
  ['ufw', 'reset'],
  ['ufw', '--force', 'reset'],
  ['ufw', 'delete', 'allow', '22/tcp'],
  ['ufw', 'limit', '22'],
  ['firewall-cmd', '--panic-on'],
  ['netfilter-persistent', 'flush'],
  ['install-config', '/etc/sudoers.d/x'],
  ['install-config', '/etc/systemd/system/cakeagent.service'],
  ['install-config', '/etc/nginx/../ssh/sshd_config'],
  ['remove-config', '/etc/shadow'],
];

for (const args of denied) {
  test(`helper refuses: ${args.join(' ')}`, () => {
    const r = helper(...args);
    assert.equal(r.code, 1, `exit code for ${args.join(' ')}: ${r.err}`);
    assert.match(r.err, /Denied/);
    assert.doesNotMatch(r.out, /RAN/);
  });
}

// Ordinary admin commands still get through to the tool.
const allowed: string[][] = [
  ['systemctl', 'reload', 'ssh'],
  ['systemctl', 'status', 'sshd'],
  ['systemctl', 'restart', 'nginx'],
  ['systemctl', 'daemon-reload'],
  ['systemctl', 'restart', 'fail2ban'],
  ['systemctl', 'enable', 'nginx.service'],
  ['apt', 'install', 'g++', 'python3.12'],
  ['iptables', '-P', 'INPUT', 'DROP'],
  ['iptables', '-A', 'INPUT', '-pTCP', '--dport', '80', '-j', 'ACCEPT'],
  ['nft', '-a', 'list', 'ruleset'],
  ['nft', 'list', 'ruleset'],
  ['ufw', 'default', 'deny', 'incoming'],
  ['ufw', 'reload'],
  ['fail2ban-client', 'set', 'sshd', 'banip', '1.2.3.4'],
  ['netfilter-persistent', 'save'],
  ['nft', 'add', 'rule', 'inet', 'filter', 'input', 'tcp', 'dport', '80', 'accept'],
  ['nft', 'add rule inet filter input tcp dport { 80, 443 } ct state new accept'],
  ['nft', 'add rule inet filter input tcp dport 8000-8010 accept'],
  ['iptables', '-A', 'INPUT', '-p', 'tcp', '--dport', '80', '-j', 'ACCEPT'],
  ['iptables', '-A', 'INPUT', '-p', 'tcp', '--dport=80', '-j', 'ACCEPT'],
  ['ufw', 'allow', '80/tcp'],
  ['ufw', 'deny', '2222/tcp'],
  ['ufw', 'delete', 'allow', '80/tcp'],
  ['firewall-cmd', '--add-port=443/tcp'],
  ['firewall-cmd', '--zone=public', '--add-service', 'http', '--permanent'],
  ['firewall-cmd', '--remove-service', 'http'],
  ['firewall-cmd', '--remove-port', '8080/tcp'],
  ['certbot', 'renew', '--quiet'],
  ['certbot', 'certonly', '--webroot', '-w', '/var/www/html', '-d', 'example.com', '-n', '--agree-tos', '-m', 'a@b.c', '--preferred-challenges', 'http'],
];
for (const args of allowed) {
  test(`helper allows: ${args.join(' ')}`, () => {
    const r = helper(...args);
    assert.match(r.out, /RAN/, r.err);
  });
}

test('helper: every root job runs without a terminal', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../setup.sh', import.meta.url), 'utf-8');
  // Only the install, which has no subcommand, reads from the terminal.
  assert.match(src.slice(0, src.indexOf('exec </dev/tty')), /if \[ -z "\$\{1:-\}" \] && [^\n]*; then\n\s*$/);
  // A failing job must still write its result (no bare RC=$? under set -e).
  assert.match(src, /< \/dev\/null \|\| RC=\$\?/);
});

test('helper: a root job that is still running is not started again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'helper-job-'));
  // systemd calls a oneshot unit "activating" while it runs; is-active fails then.
  writeFileSync(join(dir, 'systemctl'), '#!/bin/sh\ncase "$1" in show) echo activating ;; is-active) exit 3 ;; *) echo "RAN $*" ;; esac\n', { mode: 0o755 });
  const r = spawnSync('bash', [SETUP, 'run-job', 'update'], {
    env: { ...process.env, CAKEAGENT_HELPER_SELFTEST: '1', PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf-8',
  });
  assert.equal(r.stdout, 'already running\n');
});

test('update: packages, sudo rules and users come from the new release', () => {
  const src = readFileSync(SETUP, 'utf-8');
  const upd = src.slice(src.indexOf('if [ "${1:-}" = "update" ]'), src.indexOf('# --- Refresh'));
  assert.ok(upd.indexOf('install_helper "$VERIFIED/setup.sh"') < upd.indexOf('"$BASH_BIN" "$HELPER" refresh'));
  assert.doesNotMatch(upd, /^\s*(ensure_packages|write_sudoers|ensure_vault|ensure_mcp_user)\b/m, 'not from the old script');
  // Root and people only: the bot has no rule for these.
  assert.doesNotMatch(src.slice(src.indexOf('write_sudoers()'), src.indexOf('ensure_vault()')), /refresh|export-logins/);
});

test('update: database copy is taken and put back', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const src = (await import('node:fs')).readFileSync(SETUP, 'utf-8');
  const fns = src.slice(src.indexOf('# >>> dbsnap'), src.indexOf('# <<< dbsnap'));
  const data = mkdtempSync(join(tmpdir(), 'dbsnap-'));
  writeFileSync(join(data, 'store.db'), 'old');
  writeFileSync(join(data, 'store.db-wal'), 'oldwal');
  const run = (cmd: string) => spawnSync('bash', ['-c', `as_svc() { "$@"; }\n${fns}\n${cmd}`], { encoding: 'utf-8' });
  assert.equal(run(`db_snapshot '${data}'`).status, 0);
  // The new version migrates and checkpoints: the WAL is gone, a SHM appears.
  writeFileSync(join(data, 'store.db'), 'new');
  writeFileSync(join(data, 'store.db-shm'), 'newshm');
  (await import('node:fs')).rmSync(join(data, 'store.db-wal'));
  assert.equal(run(`db_restore '${data}'`).status, 0);
  assert.equal(readFileSync(join(data, 'store.db'), 'utf-8'), 'old');
  assert.equal(readFileSync(join(data, 'store.db-wal'), 'utf-8'), 'oldwal');
  assert.equal(existsSync(join(data, 'store.db-shm')), false);
  assert.deepEqual(readdirSync(join(data, '.pre-update')).sort(), ['store.db', 'store.db-wal']);
  // Without a copy there is nothing to put back.
  const empty = mkdtempSync(join(tmpdir(), 'dbsnap-'));
  assert.notEqual(run(`db_restore '${empty}'`).status, 0);
  // The update stops the service before the copy and restores after the rollback.
  const upd = src.slice(src.indexOf('if [ "${1:-}" = "update" ]'));
  assert.ok(upd.indexOf('systemctl stop "$SERVICE_NAME"') < upd.indexOf('db_snapshot "$INSTALL_DIR/data"'));
  const back = upd.indexOf('        rollback\n');
  assert.ok(back > 0 && back < upd.indexOf('if [ "$SNAP" = 1 ]'));
  // A failed start rolls back too, and the old unit file is put back.
  assert.match(upd, /if systemctl start "\$SERVICE_NAME"; then/);
  assert.match(upd, /mv -f "\$PREV_UNIT" "\$UNIT_FILE"/);
});

test('privilege split: the agent user (same group) cannot write to the code', () => {
  const src = readFileSync(SETUP, 'utf-8');
  const fns = src.slice(src.indexOf('# >>> svcfiles'), src.indexOf('# <<< svcfiles'));
  const dir = mkdtempSync(join(tmpdir(), 'svcfiles-'));
  // sudo with the distro default umask 002; `sudo -u user cmd…` runs cmd here.
  const run = (cmd: string) => spawnSync('bash', ['-c', `umask 002; sudo() { shift 2; "$@"; }\nSERVICE_USER=$(id -un) INSTALL_DIR='${dir}'\n${fns}\n${cmd}`], { encoding: 'utf-8' });
  const mode = (p: string) => statSync(join(dir, p)).mode & 0o777;
  assert.equal(run(`as_svc mkdir '${dir}/dist'; as_svc touch '${dir}/dist/index.js'`).status, 0);
  assert.equal(mode('dist'), 0o755);
  assert.equal(mode('dist/index.js'), 0o644);
  // What an older install left writable is closed; the shared folders stay open.
  assert.equal(run(`mkdir -p '${dir}/node_modules' '${dir}/workspace' '${dir}/data/tmp'; touch '${dir}/node_modules/a.js' '${dir}/workspace/n.md'; close_code`).status, 0);
  assert.equal(mode('node_modules'), 0o755);
  assert.equal(mode('node_modules/a.js'), 0o644);
  assert.equal(mode('workspace/n.md'), 0o664);
  assert.equal(mode('data/tmp'), 0o775);
  // Every npm, build and git step goes through as_svc.
  assert.doesNotMatch(src, /sudo -u "\$SERVICE_USER" bash/);
});

test('install: the privilege split is on from the first start', () => {
  const src = readFileSync(SETUP, 'utf-8');
  const install = src.slice(src.indexOf('# --- Install ---'));
  const on = install.indexOf('if ! "$BASH_BIN" "$HELPER" privsep; then');
  assert.ok(on > install.indexOf('sudo systemctl enable "$SERVICE_NAME"'), 'after .env, helper and unit are in place');
  assert.ok(on < install.indexOf('sudo systemctl start "$SERVICE_NAME"'), 'a start without it only when it failed');
  // The bot uses the split once this is set, so it comes last.
  const job = src.slice(src.indexOf('if [ "${1:-}" = "privsep" ]'), src.indexOf('# --- Update'));
  assert.ok(job.indexOf('set_env_var CAKEAGENT_AGENT_USER') > job.indexOf('write_sudoers ||'));
});

test('service file: containers can start in it', () => {
  // Checked for real in a VM: with any of these the browser never starts.
  const unit = readFileSync(resolve('cakeagent.service'), 'utf-8');
  assert.doesNotMatch(unit, /^(?:ProtectHostname|ProtectKernelTunables)=(?:true|yes)/m);
  assert.match(unit, /^DeviceAllow=\/dev\/net\/tun rw$/m);
  assert.match(unit, /^BindPaths=-\/dev\/net\/tun$/m);
  // The build (setup.sh browser) and the service use the same runtime dir.
  assert.match(unit, /^RuntimeDirectory=cakeagent$/m);
  assert.match(unit, /^MemoryMax=75%$/m);
  assert.match(unit, /^OOMPolicy=continue$/m);
  assert.match(unit, /^Environment=XDG_RUNTIME_DIR=\/run\/cakeagent$/m);
  assert.match(readFileSync(SETUP, 'utf-8'), /RUNTIME_DIR="\/run\/\$SERVICE_NAME"/);
});

test('update: one that was cut off starts again from the version that last ran', () => {
  const src = readFileSync(SETUP, 'utf-8');
  const part = src.slice(src.indexOf('  DONE=$(cat "$INSTALLED_FILE"'), src.indexOf('  installed() {'));
  const dir = mkdtempSync(join(tmpdir(), 'cutoff-'));
  const run = (cmd: string) => spawnSync('bash', ['-ec', cmd], { cwd: dir, encoding: 'utf-8' });
  const git = 'git -c user.name=t -c user.email=t@x.test -c commit.gpgsign=false';
  assert.equal(run(`git init -q . && ${git} commit -q --allow-empty -m 1 && ${git} commit -q --allow-empty -m 2`).status, 0);
  const at = (rev: string) => run(`git rev-parse ${rev}`).stdout.trim();
  const from = (installed: string | null, head = at('HEAD')) => {
    writeFileSync(join(dir, 'installed'), installed ?? '');
    const r = run(`as_svc() { "$@"; }; INSTALLED_FILE='${dir}/installed'; BEFORE=${head}\n${part}\necho "$BEFORE"`);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim().split('\n').at(-1);
  };
  assert.equal(from(at('HEAD~1')), at('HEAD~1'), 'the code moved on, but never ran');
  assert.equal(from(at('HEAD')), at('HEAD'));
  assert.equal(from(null), at('HEAD'), 'no note yet (an older install)');
  assert.equal(from('0'.repeat(40)), at('HEAD'));
  assert.equal(from(at('HEAD'), at('HEAD~1')), at('HEAD~1'), 'put back by hand to an older version');
  // Every way out after the code changed goes back to that version.
  const upd = src.slice(src.indexOf('if [ "${1:-}" = "update" ]'), src.indexOf('# --- Refresh'));
  assert.equal(upd.match(/if \[ "\$CHANGED" = 1 \]; then rollback; fi/g)?.length, 2);
});

test('privilege split: shared folders are opened by the owner of each file, never by root', () => {
  const src = readFileSync(SETUP, 'utf-8');
  const fn = src.slice(src.indexOf('share_dir() {'), src.indexOf('# <<< svcfiles'));
  assert.doesNotMatch(fn, /^\s*(?:find|chmod|chgrp|setfacl)\b/m);
  // Started from a folder the other users cannot enter (root's home).
  for (const job of ['browser', 'privsep']) {
    const block = src.slice(src.indexOf(`if [ "\${1:-}" = "${job}" ]`));
    assert.ok(block.indexOf('\n  cd /') > 0 && block.indexOf('\n  cd /') < block.indexOf('sudo -u'), job);
  }
});
