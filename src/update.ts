// Safe self-update: pick the target (newest signed tag when a signer is
// pinned, else origin's branch), build, test, and roll back on any failure.
//
// Signed releases are optional. When /etc/cakeagent/allowed_signers exists
// (root-owned, written by setup.sh), only `v*` tags whose SSH signature
// verifies against it are accepted; plain branch commits are ignored.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const ALLOWED_SIGNERS = '/etc/cakeagent/allowed_signers';
export const UPSTREAM_FILE = '/etc/cakeagent/upstream';

export interface Source { url: string; branch: string }

/**
 * Where `setup.sh update` takes releases from ("<https url> [branch]",
 * root-owned). The preview reads it too, so both name the same commit.
 */
export function readUpstream(file = UPSTREAM_FILE): Source | null {
  let line: string;
  try { line = readFileSync(file, 'utf-8'); } catch { return null; }
  const [url = '', branch = 'main'] = line.trim().split(/\s+/);
  if (!/^https:\/\/\S+$/.test(url) || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-')) return null;
  return { url, branch };
}

export type Run = (cmd: string, args: string[], opts?: { timeout?: number }) => Promise<string>;

export interface UpdateResult { status: 'up-to-date' | 'updated' | 'refused' | 'failed'; message: string; before?: string; after?: string }

/** Newest tag first, by version order. Only `v1.2.3`-style names. */
export function sortVersionTags(tags: string[]): string[] {
  const parse = (t: string) => t.slice(1).split('.').map(n => parseInt(n, 10));
  return tags
    .filter(t => /^v\d+(\.\d+){0,2}$/.test(t))
    .sort((a, b) => {
      const pa = parse(a), pb = parse(b);
      for (let i = 0; i < 3; i++) {
        const d = (pb[i] ?? 0) - (pa[i] ?? 0);
        if (d !== 0) return d;
      }
      return 0;
    });
}

// This check runs as the service user in its own checkout, so a compromised
// agent could still fake it (repo config, refs). That only ever changes code
// the service user runs anyway; everything root installs comes from
// `setup.sh update`, which verifies in a root-owned mirror instead.
function verifyArgs(signers: string, tag: string): string[] {
  return ['-c', 'gpg.format=ssh', '-c', 'gpg.ssh.program=ssh-keygen', '-c', `gpg.ssh.allowedSignersFile=${signers}`, 'verify-tag', '--', tag];
}

/** Resolve the commit to move to. Throws with a user-facing reason. */
export async function resolveTarget(git: (args: string[]) => Promise<string>, signers: string | null, source: Source | null = null): Promise<{ ref: string; label: string }> {
  if (!signers && source) {
    await git(['fetch', '--quiet', '--no-tags', source.url, `refs/heads/${source.branch}`]);
    return { ref: (await git(['rev-parse', 'FETCH_HEAD'])).trim(), label: source.branch };
  }
  if (!signers) {
    await git(['fetch', '--quiet', 'origin']);
    const upstream = (await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim();
    return { ref: (await git(['rev-parse', upstream])).trim(), label: upstream };
  }
  await git(['fetch', '--quiet', '--tags', '--force', source?.url ?? 'origin']);
  const tags = sortVersionTags((await git(['tag', '--list', 'v*'])).split('\n').map(t => t.trim()).filter(Boolean));
  for (const tag of tags) {
    try {
      await git(verifyArgs(signers, tag));
      return { ref: (await git(['rev-parse', `${tag}^{commit}`])).trim(), label: tag };
    } catch {
      // Unsigned or signed by someone else: skip, never fall back to it.
    }
  }
  throw new Error('No release tag with a trusted signature was found.');
}

/**
 * What an update would bring: the target (same choice as the update itself)
 * and the commit subjects from here to there. Empty list = up to date.
 * Read-only apart from the fetch.
 */
export async function whatsNew(run: Run, opts: { signersFile?: string; upstreamFile?: string } = {}): Promise<{ label: string; subjects: string[]; total: number }> {
  const git = (args: string[]) => run('git', args, { timeout: 120_000 });
  const signers = existsSync(opts.signersFile ?? ALLOWED_SIGNERS) ? (opts.signersFile ?? ALLOWED_SIGNERS) : null;
  const target = await resolveTarget(git, signers, readUpstream(opts.upstreamFile));
  const out = await git(['log', '--no-merges', '--format=%s', `HEAD..${target.ref}`]);
  const all = out.split('\n').map(l => l.replace(/[\u0000-\u001f\u007f]/g, '').trim()).filter(Boolean);
  return { label: target.label, subjects: all.slice(0, 12).map(l => l.slice(0, 120)), total: all.length };
}

export function whatsNewText(n: { label: string; subjects: string[]; total: number }): string {
  if (!n.total) return 'Already up to date.';
  const more = n.total > n.subjects.length ? `\n…and ${n.total - n.subjects.length} more` : '';
  return `New in ${n.label} (${n.total} change${n.total > 1 ? 's' : ''}):\n${n.subjects.map(l => `• ${l}`).join('\n')}${more}\n\n` +
    'The update runs the tests first and rolls back if anything fails.';
}

export async function safeUpdate(run: Run, opts: { signersFile?: string; upstreamFile?: string } = {}): Promise<UpdateResult> {
  const git = (args: string[]) => run('git', args, { timeout: 120_000 });
  const signers = existsSync(opts.signersFile ?? ALLOWED_SIGNERS) ? (opts.signersFile ?? ALLOWED_SIGNERS) : null;

  if ((await git(['status', '--porcelain', '--untracked-files=no'])).trim()) {
    return { status: 'refused', message: 'Update refused: the code has local changes. Revert or commit them first.' };
  }
  const before = (await git(['rev-parse', 'HEAD'])).trim();
  let target: { ref: string; label: string };
  try {
    target = await resolveTarget(git, signers, readUpstream(opts.upstreamFile));
  } catch (err) {
    return { status: 'refused', message: `Update refused: ${(err as Error).message}`, before };
  }
  if (target.ref === before) return { status: 'up-to-date', message: 'Already up to date.', before };
  try {
    await git(['merge-base', '--is-ancestor', before, target.ref]);
  } catch {
    return { status: 'refused', message: `Update refused: ${target.label} is not a fast-forward of the running version.`, before };
  }

  const build = async () => {
    await run('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit'], { timeout: 900_000 });
    await run('npm', ['run', 'build'], { timeout: 600_000 });
  };
  try {
    await git(['merge', '--ff-only', '--quiet', target.ref]);
    await build();
    await run('npm', ['test'], { timeout: 900_000 });
  } catch (err) {
    const reason = (err as Error).message.slice(-300);
    try {
      await git(['reset', '--hard', '--quiet', before]);
      await build();
    } catch (rbErr) {
      return { status: 'failed', message: `Update failed and the rollback failed too: ${(rbErr as Error).message.slice(-200)}. Run \`sudo bash setup.sh update\` on the server.`, before };
    }
    return { status: 'failed', message: `Update to ${target.label} failed, rolled back. Reason: ${reason}`, before };
  }
  // Files root installs (helper, unit) only change with `setup.sh update`.
  const installerChanged = await git(['diff', '--quiet', before, target.ref, '--', 'setup.sh', 'cakeagent.service'])
    .then(() => false, () => true);
  const note = installerChanged ? ' This release also changes the installer: run `sudo bash /usr/local/lib/cakeagent/setup.sh update` on the server once to apply it.' : '';
  return { status: 'updated', message: `Updated to ${target.label} (${target.ref.slice(0, 7)}).${note}`, before, after: target.ref };
}

// After a restart the new process reports the finished update once it is up.
export interface PendingUpdate { chatId: string; before: string; after: string; message: string }

export function savePendingUpdate(dataDir: string, p: PendingUpdate): void {
  writeFileSync(join(dataDir, 'update-pending.json'), JSON.stringify(p), { mode: 0o600 });
}

export function takePendingUpdate(dataDir: string): PendingUpdate | null {
  const path = join(dataDir, 'update-pending.json');
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as PendingUpdate;
  } catch {
    return null;
  } finally {
    rmSync(path, { force: true });
  }
}

/** Written once the process has run for a while: setup.sh update waits for it. */
export function writeHealthMarker(dataDir: string): void {
  writeFileSync(join(dataDir, 'health'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
}
