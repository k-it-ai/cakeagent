// Cloud files through rclone (Google Drive, iCloud Drive, Dropbox, OneDrive,
// S3, WebDAV …). The rclone config lives in data/rclone/ (readable by the
// orchestrator only); the agent works with paths, never with credentials.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { configValue } from '../secrets.js';

export function driveConfigured(env = process.env): boolean {
  return !!configValue('RCLONE_REMOTE', env);
}

/** iCloud Photos is read-only: no receipts, uploads or backups there. */
export function driveWritable(env = process.env): boolean {
  return driveConfigured(env) && configValue('RCLONE_READONLY', env) !== '1';
}

/** Remote-relative path: no traversal, no option injection, no control chars. */
export function safeRemotePath(p: string): string | null {
  const clean = p.trim().replace(/^\/+/, '');
  if (clean.length > 500) return null;
  if (/[\x00-\x1f]/.test(clean) || clean.startsWith('-')) return null;
  if (clean.split('/').some(seg => seg === '..')) return null;
  return clean;
}

/** rclone's config lives in data/rclone (orchestrator only). */
export function rcloneConfPath(dataDir: string): string {
  return join(dataDir, 'rclone', 'rclone.conf');
}

/** A minimal environment for rclone: no orchestrator secrets. */
export function rcloneEnv(dataDir: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: process.env.HOME, RCLONE_CONFIG: rcloneConfPath(dataDir) };
}

export function rclone(dataDir: string, args: string[], timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('rclone', args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: rcloneEnv(dataDir),
    }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).slice(0, 500)));
      else resolve(stdout);
    });
  });
}

export function remote(path: string): string {
  return `${configValue('RCLONE_REMOTE')}:${path}`;
}

export async function driveList(dataDir: string, path: string): Promise<Array<{ path: string; size: number; isDir: boolean; modified: string }>> {
  const out = await rclone(dataDir, ['lsjson', '--max-depth', '1', '--', remote(path)]);
  const items = JSON.parse(out) as Array<{ Path: string; Size: number; IsDir: boolean; ModTime: string }>;
  return items.slice(0, 200).map(i => ({ path: i.Path, size: i.Size, isDir: i.IsDir, modified: i.ModTime }));
}

export async function driveDownload(dataDir: string, path: string, localDir: string): Promise<void> {
  // One file: `copy` of a folder would pull in everything below it.
  const item = JSON.parse(await rclone(dataDir, ['lsjson', '--stat', '--', remote(path)])) as { IsDir?: boolean; Size?: number };
  if (item.IsDir) throw new Error('That is a folder: download one file at a time (drive_list shows its files).');
  if ((item.Size ?? 0) > 50 * 1024 * 1024) throw new Error('That file is larger than 50 MB.');
  await rclone(dataDir, ['copy', '--max-size', '50M', '--', remote(path), localDir], 600_000);
}

export async function driveUpload(dataDir: string, localPath: string, remoteDir: string): Promise<void> {
  if (!driveWritable()) throw new Error('The connected drive is read-only (iCloud Photos).');
  await rclone(dataDir, ['copy', '--', localPath, remote(remoteDir)], 600_000);
}
