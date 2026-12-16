// Optional privilege split: run Claude Code (and so every Bash command and
// external MCP server) as a second, weaker user.
//
// Why: the orchestrator holds the Telegram token, mail/CalDAV passwords, the
// backup password, the Vapi key, the vault key and the database. As the same
// user, a prompt-injected shell could read them from /proc/<pid>/environ or
// data/. As another user under ProtectProc=invisible it cannot see the
// orchestrator's process, and data/ is closed to it except tmp/ and downloads/.
//
// Turned on by `sudo bash setup.sh privsep`, which creates the user, sets the
// file permissions and writes CAKEAGENT_AGENT_USER to .env.

import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';

export function agentUser(env = process.env): string | null {
  const u = env.CAKEAGENT_AGENT_USER?.trim();
  return u && /^[a-z_][a-z0-9_-]{0,31}$/.test(u) ? u : null;
}

// sudo sets these for the target user; passing the orchestrator's values
// would point the agent at directories it cannot use.
const NOT_FORWARDED = new Set(['HOME', 'USER', 'LOGNAME', 'MAIL', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']);

/** The sudo argv for one Claude Code launch. Exported for tests. */
export function sudoArgs(user: string, o: Pick<SpawnOptions, 'command' | 'args' | 'env'>): string[] {
  const keep = Object.keys(o.env)
    .filter(k => o.env[k] !== undefined && !NOT_FORWARDED.has(k) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  // sudo's secure_path replaces PATH, so the command must be absolute.
  const command = isAbsolute(o.command) ? o.command : (o.command === 'node' ? process.execPath : o.command);
  return ['-n', '-u', user, `--preserve-env=${keep.join(',')}`, '--', command, ...o.args];
}

export function makeSpawner(user: string): (o: SpawnOptions) => SpawnedProcess {
  return (o) => spawn('sudo', sudoArgs(user, o), {
    cwd: o.cwd,
    env: o.env as NodeJS.ProcessEnv,
    signal: o.signal,
    stdio: ['pipe', 'pipe', 'inherit'],
  }) as unknown as SpawnedProcess;
}
