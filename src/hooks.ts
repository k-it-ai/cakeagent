import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import type { RunState } from './types.js';
import { getKvJson, logAudit, setKv } from './store.js';
import { isSafeOutboundUrl, canonicalPath, isPathInside, readFileNoFollow, splitMcpName } from './security.js';
import { requestApproval, DEFAULT_APPROVAL_TIMEOUT_MS, MAX_CARD_DETAIL } from './approvals.js';
import { bashApproval, fetchesFromNetwork, isSimpleReadCommand, mcpApproval, QUOTED, taintSource } from './policy.js';
import { neverAllow, ruleFor, setRule } from './rules.js';
import { log } from './logger.js';
import { homedir } from 'node:os';
import { agentUser } from './privsep.js';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { existsSync, lstatSync, readdirSync } from 'node:fs';

// Normalize command for pattern matching. Quotes and backslashes are removed
// (to defeat `b"a"sh`), and newlines are folded to spaces (to defeat
// `cat\n.env` / backslash-newline continuations).
export function normalizeCommand(cmd: string): string {
  return cmd.replace(/["'\\]/g, '').replace(/[\r\n]+/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

const PROJECT_ROOT = resolve(process.cwd());
const ESCAPED_ROOT = escapeRegExp(PROJECT_ROOT);
const DEFAULT_DATA_DIR = resolve(process.env.DATA_DIR || join(PROJECT_ROOT, 'data'));
const HELPER_DIR = '/usr/local/lib/cakeagent';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The agent's cwd is the workspace, so relative paths are resolved
// there. Absolute paths (and traversal such as ../../src) still need to be
// checked against the installation tree.
const SELF_PROTECTED_PATHS = [
  // The install tree is code the orchestrator runs (node_modules on start,
  // tests, .git and .npmrc during /update). The agent writes only in workspace/,
  // data/ and its own home under the privilege split; those have own rules.
  new RegExp(`^${ESCAPED_ROOT}(?:/(?!(?:workspace|data|agent-home)(?:/|$)).*)?$`),
  new RegExp(`^${escapeRegExp(HELPER_DIR)}(?:/|$)`),
];

// The home Bash sees: under the privilege split sudo gives the agent user its
// own (setup.sh: <install>/agent-home), otherwise it is the service user's.
function agentHome(): string {
  return agentUser() ? join(PROJECT_ROOT, 'agent-home') : homedir();
}

class GlobTooBroad extends Error {}
const MAX_PATH_LOOKUPS = 20_000;

/**
 * The path lookups for one command. Each path and wildcard is looked up once,
 * and there is an end to it: these checks run in the bot's own process, so a
 * command with hundreds of `cd` or wildcards would hold up everything else.
 */
class PathLookup {
  private left = MAX_PATH_LOOKUPS;
  private readonly real = new Map<string, string>();
  private readonly globs = new Map<string, string[]>();

  private spend(n: number): void {
    this.left -= n;
    if (this.left < 0) throw new GlobTooBroad();
  }

  canonical(path: string): string {
    let real = this.real.get(path);
    if (real === undefined) {
      this.spend(1);
      this.real.set(path, real = canonicalPath(path));
    }
    return real;
  }

  /** The existing paths an absolute glob pattern can name; throws GlobTooBroad. */
  glob(pattern: string): string[] {
    const known = this.globs.get(pattern);
    if (known) return known;
    let current = ['/'];
    for (const segment of pattern.split('/').filter(Boolean)) {
      const next: string[] = [];
      if (!SEGMENT_GLOB_CHAR.test(segment)) {
        for (const dir of current) next.push(join(dir, segment));
      } else {
        const re = segmentRegExp(segment);
        for (const dir of current) {
          this.spend(1);
          let names: string[];
          try { names = readdirSync(dir); } catch { continue; }
          this.spend(names.length);
          for (const name of names) if (re.test(name)) next.push(join(dir, name));
        }
      }
      current = next;
    }
    this.globs.set(pattern, current);
    return current;
  }
}

/** Split a normalized command into path-like tokens (redirections included), each once. */
function bashTokens(cmd: string): string[] {
  const tokens: string[] = [];
  const re = /(?:^|[\s=<>|;&])([^\s;|&<>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cmd)) !== null) {
    let token = match[1]!;
    // `--file=/path`, `curl @file`, and similar forms still name a path.
    const eq = token.indexOf('=');
    if (eq >= 0) token = token.slice(eq + 1);
    if (token.startsWith('@')) token = token.slice(1);
    if (token) tokens.push(token);
  }
  // A bare `cd` goes home.
  if (/(?:^|[;&|])\s*cd\s*(?:$|[;&|])/.test(cmd)) tokens.push('~');
  return [...new Set(tokens)];
}

function tokenCandidates(token: string, baseDir: string, look: PathLookup, extraDirs: string[] = []): string[] {
  if (!token || (token.startsWith('/dev/') && resolve(token).startsWith('/dev/'))) return [];
  // Support options with an attached path (`-o/etc/passwd`, `-I/usr`), which
  // otherwise look like flags and bypass the path check.
  const attachedPath = token.match(/^-[A-Za-z]+(\/.*)$/);
  if (attachedPath) token = attachedPath[1]!;
  else if (token.startsWith('-')) return [];
  // Expand the two shell variables whose values we actually know. Other
  // variables are left unresolved rather than guessed; the static hook cannot
  // be a sandbox for arbitrary interpreter code (see README security notes).
  if (token === '$HOME' || token === '${HOME}') token = agentHome();
  else if (token.startsWith('$HOME/')) token = agentHome() + token.slice(5);
  else if (token.startsWith('${HOME}/')) token = agentHome() + token.slice(7);
  else if (token === '$PWD' || token === '${PWD}') token = baseDir;
  else if (token.startsWith('$PWD/')) token = baseDir + token.slice(4);
  else if (token.startsWith('${PWD}/')) token = baseDir + token.slice(6);

  const candidates: string[] = [];
  const add = (absolute: string) => {
    candidates.push(absolute, look.canonical(absolute));
  };

  if (isAbsolute(token)) add(resolve(token));
  // `~`, `~/x` and, to be safe, `~name/x`: the named user may be this one.
  else if (token.startsWith('~')) add(join(agentHome(), token.replace(/^[^/]*/, '')));
  else {
    add(resolve(baseDir, token));
    // A `cd dir && ...` chain changes how later relative paths resolve. The
    // Claude Code shell can also carry cwd within the project; we disable that
    // below with CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR, but still check the
    // command's explicit cd targets here.
    for (const dir of extraDirs) add(resolve(dir, token));
  }
  return candidates;
}

function bashCdTargets(cmd: string, baseDir: string, look: PathLookup): string[] {
  const targets = new Set<string>();
  const re = /(?:^|[;&|])\s*(?:cd|pushd)\s+([^\s;|&]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cmd)) !== null) {
    const token = match[1]!;
    const candidates = tokenCandidates(token, baseDir, look);
    if (candidates[0]) targets.add(candidates[0]);
  }
  return [...targets];
}

// Shell globs and braces: bash expands `/op?/cakeagent/.en{a..z}` to a path
// the literal checks never see, so the existing paths a pattern can reach are
// listed (a superset of bash: dotfiles always match) and checked too.
const GLOB_CHAR = /[*?[{]/;
const SEGMENT_GLOB_CHAR = /[*?[]/;   // braces are expanded before segments are matched
const MAX_BRACE_WORDS = 256;

function expandBraces(word: string, out: string[]): void {
  let unclosed = 0;
  for (let open = word.indexOf('{'); open >= 0; open = word.indexOf('{', open + 1)) {
    let depth = 0, close = -1;
    const commas: number[] = [];
    for (let i = open; i < word.length; i++) {
      if (word[i] === '{') depth++;
      else if (word[i] === '}' && --depth === 0) { close = i; break; }
      else if (word[i] === ',' && depth === 1) commas.push(i);
    }
    if (close < 0) {
      if (++unclosed > 100) throw new GlobTooBroad();
      continue;
    }
    const body = word.slice(open + 1, close);
    let alts: string[] | null = null;
    if (commas.length) {
      alts = [];
      let from = open + 1;
      for (const c of [...commas, close]) { alts.push(word.slice(from, c)); from = c + 1; }
    } else {
      const range = body.match(/^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.-?\d+)?$/);
      if (range) {
        const numeric = /\d/.test(range[1]!);
        const a = numeric ? Number(range[1]) : range[1]!.charCodeAt(0);
        const b = numeric ? Number(range[2]) : range[2]!.charCodeAt(0);
        if (Math.abs(b - a) >= MAX_BRACE_WORDS) throw new GlobTooBroad();
        alts = [];
        for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) alts.push(numeric ? String(i) : String.fromCharCode(i));
      }
    }
    if (!alts) continue;
    for (const alt of alts) expandBraces(word.slice(0, open) + alt + word.slice(close + 1), out);
    return;
  }
  if (out.length >= MAX_BRACE_WORDS) throw new GlobTooBroad();
  out.push(word);
}

/** The command with every brace list written out. */
function expandAllBraces(cmd: string): string {
  return cmd.replace(/[^\s;|&<>]+/g, word => {
    if (!word.includes('{')) return word;
    const words: string[] = [];
    expandBraces(word, words);
    return words.join(' ');
  });
}

/**
 * The same with quotes respected: in {sudo,"a b"} the space and in {sudo,"}"}
 * the brace belong to a word. They are held as private characters meanwhile.
 */
function expandQuotedBraces(raw: string): string {
  const special = ' \t\r\n;|&<>{},';
  const held = raw.replace(QUOTED, q => q.replace(/[\s;|&<>{},]/g, c => {
    const i = special.indexOf(c);
    return i < 0 ? c : String.fromCharCode(0xE000 + i);
  }));
  return expandAllBraces(normalizeCommand(held))
    .replace(/[\uE000-\uE00B]/g, c => (c < '\uE004' ? ' ' : special[c.charCodeAt(0) - 0xE000]!));
}

/** Where a [...] at `open` ends, as bash reads it: a `]` right at the start and [:alpha:] belong to it. -1: not closed. */
function bracketEnd(segment: string, open: number): number {
  let i = open + 1;
  if (segment[i] === '!' || segment[i] === '^') i++;
  if (segment[i] === ']') i++;
  while (i < segment.length && segment[i] !== ']') {
    const named = /^\[([:.=])/.exec(segment.slice(i, i + 2))?.[1];
    const close = named ? segment.indexOf(`${named}]`, i + 2) : -1;
    i = close < 0 ? i + 1 : close + 2;
  }
  return i < segment.length ? i : -1;
}

function segmentRegExp(segment: string): RegExp {
  if (segment.length > 1000) throw new GlobTooBroad();   // a file name has 255 characters at most
  // The text between the stars, as patterns.
  const pieces = [''];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    let one = escapeRegExp(ch);
    if (ch === '*') { pieces.push(''); continue; }
    if (ch === '?') one = '.';
    else if (ch === '[') {
      const close = bracketEnd(segment, i);
      if (close > 0) {
        // Only plain sets are taken at their word; anything else ([:alpha:],
        // [z-a]) counts as any character, which finds too much, never too little.
        const set = /^([!^]?)((?:[\w.]-[\w.]|[\w.])+)$/.exec(segment.slice(i + 1, close));
        one = set ? `[${set[1] ? '^' : ''}${set[2]}]` : '.';
        try { new RegExp(one); } catch { one = '.'; }
        i = close;
      }
    }
    pieces[pieces.length - 1] += one;
  }
  // Each star stops at the first place its text fits and stays there (a
  // lookahead is not tried again): a row of stars is as quick as one.
  const [first, ...rest] = pieces;
  const last = rest.pop();
  const middle = rest.filter(Boolean).map((piece, n) => `(?=(?<s${n}>.*?${piece}))\\k<s${n}>`).join('');
  return new RegExp(`^${first}${middle}${last === undefined ? '' : `.*${last}`}$`, 's');
}

/** Path candidates of a token, its glob and brace expansions included. */
function pathCandidates(token: string, baseDir: string, look: PathLookup, extraDirs: string[] = []): string[] {
  const literal = tokenCandidates(token, baseDir, look, extraDirs);
  if (!GLOB_CHAR.test(token)) return literal;
  const candidates = [...literal];
  // tokenCandidates lists [absolute, canonical] pairs: expand each absolute form.
  for (let i = 0; i < literal.length; i += 2) {
    const words: string[] = [];
    expandBraces(literal[i]!, words);
    for (const word of words) {
      for (const match of look.glob(word)) candidates.push(match, look.canonical(match));
    }
  }
  return candidates;
}

/** Find a path under this installation's protected source tree in a Bash command. */
function findBashSelfWrite(cmd: string, baseDir: string, look: PathLookup): RegExp | null {
  const normalized = normalizeCommand(cmd);
  const cdTargets = bashCdTargets(normalized, baseDir, look);
  for (const token of bashTokens(normalized)) {
    // A shell glob can expand into protected children even though the literal
    // path (`/opt/cakeagent/*`) is not itself in the deny list; one that matches
    // nothing yet (a new file) is caught by its literal prefix.
    const globAt = token.search(GLOB_CHAR);
    const candidates = globAt < 0 ? tokenCandidates(token, baseDir, look, cdTargets) : [
      ...tokenCandidates(token.slice(0, globAt), baseDir, look, cdTargets),
      ...pathCandidates(token, baseDir, look, cdTargets),
    ];
    const hit = SELF_PROTECTED_PATHS.find(p => candidates.some(c => p.test(c)));
    if (hit) return hit;
  }
  return null;
}

function commandWrites(cmd: string): boolean {
  return /(>>?|\bsed\s+-i\b|\b(tee|cp|mv|rm|rmdir|mkdir|touch|chmod|chown|ln|truncate|install|dd|patch|rsync|unlink)\b|\bgit\s+(?:apply|checkout|restore|clean|reset|stash|switch)\b|\buniq\b|\bsort\b.*(?:\s-[A-Za-z]*o|--output)|\bfind\b.*\s-(?:fls|fprint0?|fprintf|delete)\b|\b(?:curl|wget)\b.*(?:\s-[A-Za-z]*[oO]\b|--output(?:=|\s)))/.test(cmd);
}

function searchRootAllowed(searchPath: string, baseDir: string, dataDir: string): boolean {
  const absolute = isAbsolute(searchPath) ? resolve(searchPath) : resolve(baseDir, searchPath || '.');
  const real = canonicalPath(absolute);
  const data = canonicalPath(resolve(dataDir));
  return isPathInside(canonicalPath(resolve(baseDir)), real) ||
    isPathInside(join(data, 'downloads'), real) ||
    isPathInside(join(data, 'tmp'), real);
}

// Bash can bypass Write/Edit/Read hooks, so apply the same path policy to every
// path-like token in a command. Read-only commands are checked against
// sensitive paths; commands that can write are checked against protected paths
// too. This catches relative traversal, `~` expansion, symlinked parents, and
// simple `cd` chains.
function findBashPathAccess(cmd: string, baseDir: string, dataDir: string, look: PathLookup): RegExp | null {
  const writes = commandWrites(cmd);
  const patterns = writes ? protectedPaths(dataDir) : sensitivePaths(dataDir);
  // Recursive readers must not start at the installation root (it holds .env
  // and data/) or at any folder above it or above the data folder.
  const tops = writes ? [] : [PROJECT_ROOT, canonicalPath(resolve(dataDir))];
  const cdTargets = bashCdTargets(cmd, baseDir, look);
  for (const token of bashTokens(cmd)) {
    const candidates = pathCandidates(token, baseDir, look, cdTargets);
    const hit = patterns.find(p => candidates.some(c => p.test(c)));
    if (hit) return hit;
    if (tops.some(top => candidates.some(c => isPathInside(c, top)))) return /above-the-install/;
  }
  return null;
}

// The deny rules scan the whole command; a bound keeps every scan short.
const MAX_BASH_COMMAND = 20_000;

/** Returns the first deny rule matching `cmd`, or null. */
export function findBashDeny(
  cmd: string,
  baseDir = join(PROJECT_ROOT, 'workspace'),
  dataDir = DEFAULT_DATA_DIR,
): RegExp | null {
  if (cmd.length > MAX_BASH_COMMAND) return /too-long/;
  const normalized = normalizeCommand(cmd);
  const look = new PathLookup();
  try {
    // As written, and as bash reads it once braces are expanded: a list such
    // as {sudo,-n,…} or {/some/path,} is several words. Quotes count in one
    // form and not in the other, for "$(cat {a,b})".
    for (const c of new Set([normalized, expandAllBraces(normalized), expandQuotedBraces(cmd)])) {
      const hit = [SUDO, ...BASH_DENY].find(p => p.test(c)) ??
        findBashSelfWrite(c, baseDir, look) ??
        findBashPathAccess(c, baseDir, dataDir, look);
      if (hit) return hit;
    }
    return null;
  } catch (err) {
    if (err instanceof GlobTooBroad) return /glob-too-broad/;
    throw err;
  }
}

/** Test helper: returns the first sensitive-path pattern matching `p`, or null. */
export function findSensitivePath(p: string, dataDir = DEFAULT_DATA_DIR): RegExp | null {
  return sensitivePaths(dataDir).find(r => r.test(p)) ?? null;
}

/** Test helper: returns the first protected-path pattern matching `p`, or null. */
export function findProtectedPath(p: string, dataDir = DEFAULT_DATA_DIR): RegExp | null {
  return protectedPaths(dataDir).find(r => r.test(p)) ?? null;
}

/** Reject glob patterns that can escape their search root. */
export function isUnsafeGlob(pattern: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (/^(?:[\\/]|~|[A-Za-z]:[\\/])/.test(p)) return true;
  return p.split(/[\\/]/).some(part => part.includes('..')) || p.includes('~') || p.includes('$');
}

/** Does a Grep/Glob pattern target a sensitive filename? */
function isSensitiveGlob(pattern: string): boolean {
  const normalized = pattern.replace(/\\/g, '/').toLowerCase();
  return [
    '.env', '/.ssh', 'credentials/', '/id_rsa', '/id_ed25519', '/id_ecdsa', '/id_dsa',
    '.pem', '.mcp.json', 'store.db', 'settings.json', 'memory.md',
  ].some(marker => normalized.includes(marker));
}

// Deny patterns for Bash commands — defense-in-depth layer.
// Primary security: systemd sandboxing + scoped sudoers + file path hooks.
// $() is allowed for legitimate CLI use (skills, jq, date, etc.).
// Admin commands go through the admin_command tool: the orchestrator shows the
// owner a card and runs the root helper, which checks the arguments. By
// basename too: /usr/bin/sudo and /usr/bi?/sudo are the same program.
const SUDO = /(^|[\s;&|(`])(?:\S*\/)?sudo(\s|$)/;

const BASH_DENY = [
  // Shell injection / inline execution
  /\$\(\s*(curl|wget)\b/,              // subshell exfiltration
  /\$\(\s*(rm|dd|mv)\b/,              // subshell destructive
  /`[^`]+`/,                           // backtick execution
  /\|\s*(ba)?sh\b/,                    // pipe to shell
  /\|\s*zsh\b/,
  /\beval\b/,                          // eval
  /\b(?:ba|da|k|fi|z)?sh\s+-[a-z]*c/,  // bash/dash/ksh/fish/zsh -c, combined (-lc) and with the code attached
  /\bpython[23]?\s+-c(?:\s|\S)/,       // python -c (attached or spaced)
  /\bperl\s+-[eE](?:\s|\S)/,            // perl -e/-E
  /\bnode\s+(?:-e|--eval)(?:\s|\S)/,   // node -e/--eval
  /\b(?:bun|deno|tsx)\s+(?:-e|eval)(?:\s|\S)/,
  /\bruby\s+-e(?:\s|\S)/,              // ruby -e
  /\bphp\s+-r(?:\s|\S)/,               // php -r
  /\$[(][^)]*(?:\.env|\.ssh|credentials|id_(?:rsa|ed25519|ecdsa|dsa)|\.mcp\.json|settings\.json|store\.db|memory\.md)/i,
  /\$[(]\s*</,                          // $(<file) read substitution

  // Reverse shells / exfiltration
  /\bnc\b.*-[elp]/,                    // netcat listeners
  /\bncat\b/,
  /\/dev\/(tcp|udp)\//,                // bash reverse shell
  /\bmkfifo\b/,                        // named pipe

  // The cloud provider's internal address: it hands server data and access
  // keys to any program that asks (web_fetch refuses it on its own).
  /\b169\.254\.169\.254\b|\bmetadata\.google\.internal\b|\b100\.100\.100\.200\b|\bfd00:ec2::254\b/i,

  // Destructive operations
  /;\s*rm\s+-rf?\s/,                   // chained destructive rm
  // rm -rf / or rm -rf ~ or rm -rf $HOME (no catastrophic backtracking)
  /\brm\s+(?:-[a-zA-Z]*\s+)*(?:-rf|-fr)\s+(?:\/|~|\$HOME)(?:\s|$)/,
  // rm -rf /usr, /var, /etc, etc. (no catastrophic backtracking)
  /\brm\s+(?:-[a-zA-Z]*\s+)*(?:-rf|-fr)\s+\/(?:usr|var|etc|opt|home|root|bin|sbin|lib|boot|dev|proc|sys)(?:\s|$)/,
  /\bdd\b.*\bof=/,                     // disk write
  /\/dev\/(?:fd|mem|kmem|port)(?:\/|\s|$)/,

  // Secret access — block reading sensitive files via common viewers
  /\b(cat|less|more|head|tail|grep|rg|awk|sed)\b.*(\.(env|pem)\b|\/etc\/(shadow|passwd|gshadow|group)|id_(rsa|ed25519|ecdsa|dsa)|\.ssh\/|credentials\/|\.claude\/|\.aws\/|\.kube\/|\.config\/gcloud\/|\.mcp\.json|settings\.json|store\.db|memory\.md)/,
  /\bsed\b.*\.env/,
  // env with no command dumps every variable (also via a path or wrapper)
  /(?:^|[;&|(`]\s*|\b(?:command|exec|busybox|nohup|sudo)\s+)(?:\/usr)?(?:\/bin\/)?env(?:\s+(?:-u\s+[^\s;&|)>`]+|-(?!u\s)[^\s;&|)>`]+))*\s*(?:$|[;&|)>`])/,
  /^(?:(?!\bjq\b).)*\bjq\b.*(?:\benv\b|\$ENV\b)/,  // anchored: one scan, not one per `jq`
  /\bprintenv\b/,                            // printenv (any form — no legitimate agent use)
  // The model key lives in Claude Code's environment, which Bash inherits:
  // no credential-named expansions, no indirect or prefix expansion
  // (${!v}, ${!ANTH*}), no builtins that list variables.
  /\$\{?[#!]?[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)[A-Z0-9_]*/,
  /\$\{!/,
  /(?:^|[;&|(`]\s*)(?:set|export|readonly|declare|typeset)\s*(?:$|[;&|)>`])/,
  /\b(?:export|readonly)\s+-p\b/,
  /\b(?:declare|typeset)\s+-[a-zA-Z]*[pxF]/,
  /\bcompgen\s+-[a-zA-Z]*[ve]/,

  // Critical system files — block all access via Bash (reads, writes, redirects)
  // Other config files go through admin_command install-config (allowlisted targets).
  /\/etc\/(shadow|passwd|group|gshadow)(-|\b)/,
  /\/etc\/sudoers(\.d)?\b/,
  /\/etc\/ssh\//,
  /\/etc\/pam\.d(\/|\b)/,
  /\/etc\/security(\/|\b)/,
  /\/etc\/ld\.so\.(preload|conf(\.d)?)(\/|\b)/,
  /\/etc\/profile(\.d)?(\/|\b)/,
  /\/etc\/bash\.bashrc\b/,
  /\/etc\/environment\b/,
  /\/etc\/cron\.(d|daily|hourly|monthly|weekly)(\/|\b)/,
  /\/etc\/crontab\b/,
  /\/etc\/hosts\b/,
  /\/etc\/resolv\.conf\b/,
  /\/etc\/hostname\b/,
  /\/etc\/fstab\b/,
  /\/etc\/nsswitch\.conf\b/,
  /\/etc\/sysctl\.conf\b/,
  /\/etc\/apt\/sources\.list(?!\.d)/,
  /\/etc\/apt\/trusted\.gpg/,
  /\/etc\/systemd\/system\/cakeagent/,

  // The browser container runs as this user (without the privilege split):
  // only the browse tool drives it, so the agent never reads a filled password.
  // Addressing it by id still works; after outside content every podman
  // command asks the owner anyway, and the privilege split closes it fully.
  /\bpodman\b.*\bcakeagent-browser\b/,
  /\bpodman\s+(?:container\s+)?(?:exec|attach|cp|export|commit|mount|top|logs)\b.*\s(?:-l|--latest)\b/,
  /\breboot\b/,
  /\bshutdown\b/,
  /\bpasswd\b/,
  /\busermod\b/,
  /\buseradd\b/,
  /\buserdel\b/,
  /\bvisudo\b/,

  // Filesystem security
  /\bchmod\b.*\.(ssh|env|pem)/,
  /\bchown\b.*\.(ssh|env|pem)/,
  // Managed data (skills/memory/settings) and the installation tree are
  // blocked by findBashPathAccess(), anchored to the configured data directory.

  // Enhanced validators — Unicode, control chars, process substitution, etc.
  /[\u00A0\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/,
  /[\x00-\x08\x0B\x0C\x0E-\x1F]/,
  /\bIFS\s*=/,
  /<\(/,
  />\(/,
  // A `{` with ; & or | before the next `}`. Starts at the previous `}`: one scan per stretch.
  /(?:^|\})[^{}]*\{[^};&|]*[;&|][^}]*\}/,
  /\/proc\/(self|\d+)\/environ/,
  // Another process's environment (Claude Code's own holds the model key):
  // any mention, a pid from a variable or glob, or `ps e`.
  /\benviron\b/i,
  /(?:^|\s)(?=\S*\/proc\/)[^\s*?[{]*[*?[{]/,  // a /proc path with a glob (one scan per word)
  // Persistent git config reaches the install repo (workspace/ is inside it) or
  // ~/.gitconfig: core.hooksPath / core.fsmonitor would run code during /update.
  /\bgit\b(?:\s+-[cC]\s+\S+)*\s+config\b(?!\s+(?:--get(?:-all|-regexp)?|--list|-l)\b)/,
  /\/proc\/[^\s/]*[$*?[{`(]/,
  /\bps\s+[a-zA-Z]*e[a-zA-Z]*(?:\s|$)/,
  /\b(zmodload|zpty|ztcp|zsocket|sysopen|sysread|syswrite)\b/,
  /\bjq\b.*@base64d/,
  /--\$[{(]/,
];

// Sensitive filenames that are never safe to read anywhere. Installation-
// specific state (settings.json, store.db, skills, memory) is added by
// `sensitivePaths()` so an unrelated user project named settings.json or
// data/skills is not blocked by over-broad global patterns.
const SENSITIVE_BASE_PATHS = [
  /(^|\/)\.env(\.[^/]*)?$/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)credentials(\/|$)/i,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /\.pem$/i,
  /\/etc\/(shadow|passwd|group|gshadow)(-|$)/,
  /\/etc\/ssh(\/|$)/,
  /\/etc\/(?:letsencrypt\/(?:archive|keys)|ssl\/private)(\/|$)/,
  /\/proc\/(?:self|\d+)(?:\/task\/\d+)?\/(?:environ|root|cwd|fd|map_files|mem|maps|pagemap|kcore)(\/|$)/,
  /\/dev\/(?:fd|mem|kmem|port)(\/|$)/,
  /(^|\/)\.mcp\.json$/,
  /(^|\/)\.claude(\/|$)/,
  /(^|\/)\.claude\.json$/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.config\/gcloud(\/|$)/,
  /(^|\/)\.kube(\/|$)/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.git-credentials$/,
  /(^|\/)\.netrc$/,
  /\/etc\/credstore(\.encrypted)?(\/|$)/,
  /(^|\/)rclone\.conf$/,
];

function sensitivePaths(dataDir: string): RegExp[] {
  const data = escapeRegExp(canonicalPath(resolve(dataDir)));
  return [
    ...SENSITIVE_BASE_PATHS,
    new RegExp(`^${data}/skills(?:/|$)`),
    // The whole data folder except downloads/tmp: settings, database, memory,
    // and the folder itself, so `grep -r data` cannot read them either.
    new RegExp(`^${data}(?:/(?!downloads(?:/|$)|tmp(?:/|$)).*)?$`),
    /^\/etc$/,
  ];
}

// Write/Edit is blocked for these paths. Install-tree protection is anchored
// to this project root so a user project inside the workspace remains
// editable — only CakeAgent's own source is off-limits.
function protectedPaths(dataDir: string): RegExp[] {
  return [
    ...sensitivePaths(dataDir),
    ...SELF_PROTECTED_PATHS,
    /(^|\/)CLAUDE\.md$/i,
    /(^|\/)skills\/index\.json$/,

    // Critical /etc/ paths — individual entries (replaces the blanket /etc/ block
    // so a project's own etc/ folder stays editable; the real /etc is root's).
    // The account files and /etc/ssh are sensitive to read already.
    /\/etc\/sudoers(\.d)?(\/|$)/,
    /\/etc\/pam\.d(\/|$)/,
    /\/etc\/security(\/|$)/,
    /\/etc\/ld\.so\.(preload|conf(\.d)?)(\/|$)/,
    /\/etc\/profile(\.d)?(\/|$)/,
    /\/etc\/bash\.bashrc$/,
    /\/etc\/environment$/,
    /\/etc\/cron\.(d|daily|hourly|monthly|weekly)(\/|$)/,
    /\/etc\/crontab$/,
    /\/etc\/hosts$/,
    /\/etc\/hostname$/,
    /\/etc\/resolv\.conf$/,
    /\/etc\/fstab$/,
    /\/etc\/nsswitch\.conf$/,
    /\/etc\/sysctl\.conf$/,
    /\/etc\/apt\/sources\.list$/,
    /\/etc\/apt\/trusted\.gpg/,
    /\/etc\/systemd\/system\/cakeagent/,
  ];
}

// Resolve a user-supplied path through symlinks and compare to the protected
// list. Relative paths are resolved against the agent's workspace, not the
// bot installer's process.cwd().
function resolvedPathBlocked(filePath: string, patterns: RegExp[], baseDir: string): RegExp | null {
  if (!filePath) return null;
  const absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(baseDir, filePath);

  // Match against the raw and absolute paths first (fast, covers non-existent
  // targets of Write).
  const rawHit = patterns.find(p => p.test(filePath) || p.test(absolute));
  if (rawHit) return rawHit;

  // canonicalPath resolves every existing ancestor, so a symlinked parent
  // works even when several trailing directories do not exist yet.
  const real = canonicalPath(absolute);
  return patterns.find(p => p.test(real)) ?? null;
}

function deny(reason: string) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse' as const,
      permissionDecision: 'deny' as const,
      permissionDecisionReason: reason,
    },
  };
}

function allow() {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse' as const,
      permissionDecision: 'allow' as const,
    },
  };
}

const APPROVAL_HOOK_TIMEOUT_S = Math.ceil(DEFAULT_APPROVAL_TIMEOUT_MS / 1000) + 60;

// Files a run wrote after it read outside content (absolute paths, KV; a new
// folder counts with all it holds): a later run that reads or runs one is
// tainted as well.
const TAINTED_FILES = 'tainted_files';
const MAX_TAINTED_FILES = 500;
const taintedFiles = (): string[] => getKvJson<string[]>(TAINTED_FILES) ?? [];

function noteWrittenFiles(paths: string[], tainted: boolean): void {
  const known = taintedFiles();
  if (paths.every(p => known.includes(p) === tainted)) return;
  const others = known.filter(p => !paths.includes(p));
  setKv(TAINTED_FILES, JSON.stringify(tainted ? [...others, ...paths].slice(-MAX_TAINTED_FILES) : others));
}

const isTaintedFile = (path: string, known = taintedFiles()): boolean => known.some(k => isPathInside(k, path));

/** The paths a command names, as far as they can be read off it. */
function namedPaths(command: string, baseDir: string): string[] {
  const cmd = expandAllBraces(normalizeCommand(command));
  const look = new PathLookup();
  const cdTargets = bashCdTargets(cmd, baseDir, look);
  return [...new Set(bashTokens(cmd).flatMap(t => pathCandidates(t, baseDir, look, cdTargets)))];
}

const SCRIPT_FILE = /\.(?:py|js|mjs|cjs|ts|sh|bash|rb|pl|php)$/;
const RUNS_CODE = /(?:^|[\s;&|(/])(?:python[\d.]*|node|deno|bun|tsx|ruby|perl|php|(?:ba|da|z)?sh)(?=\s|$)/;
const RUNS_FOLDER = /(?:^|[\s;&|(/])(?:pytest|npm|npx|yarn|pnpm|make|python[\d.]*\s+-m)(?=\s|$)/;

/** Whether Python has a module of this name: a file beside a script would take its place. */
function isPythonModule(name: string): boolean {
  const dirs = ['/usr/lib', '/usr/local/lib', '/opt/cakeagent-docs/lib'].flatMap(root => {
    try { return readdirSync(root).filter(d => /^python3/.test(d)).flatMap(d => ['', 'dist-packages', 'site-packages'].map(s => join(root, d, s))); } catch { return []; }
  });
  return dirs.some(d => existsSync(join(d, `${name}.py`)) || existsSync(join(d, name)));
}

/**
 * Files beside a script that it loads without the command naming them: the
 * script (or the code in the command) mentions them, or they take the place of
 * a Python module. make, npm and the like: whatever lies in the folder.
 */
function loadedFiles(command: string, named: string[], baseDir: string, known: string[]): string[] {
  const scripts = named.filter(p => SCRIPT_FILE.test(p));
  const cmd = expandAllBraces(normalizeCommand(command));
  const folder = RUNS_FOLDER.test(cmd);
  if (!scripts.length && !folder && !RUNS_CODE.test(cmd)) return [];
  const dirs = new Set([canonicalPath(baseDir), ...bashCdTargets(cmd, baseDir, new PathLookup()), ...scripts.map(p => dirname(p))]);
  const near = known.filter(k => dirs.has(dirname(k)) && !/\.(?:md|txt|csv|pdf|png|jpe?g|html?)$/i.test(k));
  if (!near.length || folder) return near;
  const words = new Set([command, ...scripts.map(p => { try { return readFileNoFollow(p).text; } catch { return ''; } })].flatMap(s => s.split(/[^\w-]+/)));
  return near.filter(k => {
    const name = basename(k).replace(/\..*$/, '');
    return words.has(name) || name === 'node_modules' || isPythonModule(name);
  });
}

/** The files a command names or loads that were written after reading outside content. */
function taintedFilesIn(command: string, baseDir: string): string[] {
  const known = taintedFiles();
  if (!known.length) return [];
  const named = namedPaths(command, baseDir);
  return [...new Set([...named.filter(p => isTaintedFile(p, known)), ...loadedFiles(command, named, baseDir, known)])];
}

/** Searches the text of every file below a folder. */
const SEARCHES_FOLDER = /\b[ef]?grep\b[^|;&]*\s(?:-[a-zA-Z]*[rR]|--(?:dereference-)?recursive\b)|(?:^|[\s;&|(/])(?:rg|ag|ack)\s/;

/** What a shell command left in the workspace since `since`: new folders (whole) and new or changed files. */
function changedSince(dir: string, since: number, budget = { left: 20_000 }): string[] {
  const out: string[] = [];
  let entries: string[] = [];
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (budget.left-- <= 0) break;
    const path = join(dir, name);
    try {
      const st = lstatSync(path);
      if (st.birthtimeMs >= since || (!st.isDirectory() && st.ctimeMs >= since)) out.push(path);
      else if (st.isDirectory()) {
        // Many changes in one folder count as the folder: the list of marks is
        // limited, and a flood must not push older ones out.
        const inside = changedSince(path, since, budget);
        out.push(...(inside.length > 20 ? [path] : inside));
      }
    } catch { /* gone again */ }
  }
  return out;
}

const NETWORK_CODE = /\b(?:requests\.\w|urllib|httpx|aiohttp|axios|fetch\s*\(|https?\.(?:get|request|client)|socket\.|curl\s|wget\s|imaplib|paramiko|Net::HTTP)/;
const INLINE_CODE = /\b(?:python[\d.]*|node|deno|bun|ruby|perl|php|(?:ba|da|z)?sh)\b[^\n;|&]*(?:\s-[a-zA-Z]*[ce]\b|\s--eval\b|<<)/;

/** A command that runs code which goes to the network itself (a script file, inline after -c/-e, or a heredoc). */
function runsNetworkCode(command: string, baseDir: string): boolean {
  if (isSimpleReadCommand(command)) return false;
  if (INLINE_CODE.test(command) && NETWORK_CODE.test(command)) return true;
  let paths: string[];
  try { paths = namedPaths(command, baseDir); } catch { return true; }  // a glob too broad to list
  return paths.some(p => {
    if (!SCRIPT_FILE.test(p) || !isPathInside(canonicalPath(baseDir), p)) return false;
    try { return lstatSync(p).size < 1_000_000 && NETWORK_CODE.test(readFileNoFollow(p).text); } catch { return false; }
  });
}

/** What the card adds to a command: those files as they are now. */
function shownFiles(paths: string[], room: number): string {
  let out = '';
  for (const p of paths) {
    let body: string;
    try { body = readFileNoFollow(p).text; } catch {
      out += `\n\n— ${basename(p)}: written after I read outside content; I can't show it here.`;
      continue;
    }
    const part = `\n\n— ${basename(p)}:\n${body}`;
    out += out.length + part.length <= room ? part
      : `\n\n— ${basename(p)} (${body.length} characters, too long to show): written after I read outside content.`;
  }
  return out;
}

/**
 * data/downloads and data/tmp hold files from outside: mail attachments,
 * drive downloads, forwarded documents, transcripts. Reading one taints the
 * run, and so does a file that a tainted run wrote.
 */
export function readsOutsideFile(
  toolName: string,
  input: { file_path?: string; path?: string; command?: string },
  dataDir: string,
  baseDir: string,
): boolean {
  const data = canonicalPath(resolve(dataDir));
  const outside = (p: string) => isPathInside(join(data, 'downloads'), p) || isPathInside(join(data, 'tmp'), p);
  if (toolName === 'Read' || toolName === 'Grep' || toolName === 'Glob') {
    const real = canonicalPath(resolve(baseDir, input.file_path ?? input.path ?? '.'));
    const known = taintedFiles();
    return outside(real) || isTaintedFile(real, known) || (toolName === 'Grep' && known.some(k => isPathInside(real, k)));
  }
  if (toolName === 'Bash') {
    const cmd = normalizeCommand(input.command ?? '');
    const look = new PathLookup();
    try {
      const cdTargets = bashCdTargets(cmd, baseDir, look);
      const known = taintedFiles();
      const below = SEARCHES_FOLDER.test(cmd);
      return bashTokens(cmd).some(t => pathCandidates(t, baseDir, look, cdTargets).some(p =>
        outside(p) || isTaintedFile(p, known) || (below && known.some(k => isPathInside(p, k))))) ||
        (below && [baseDir, ...cdTargets].some(d => known.some(k => isPathInside(canonicalPath(d), k))));
    } catch {
      return true;  // a glob too broad to list: assume it reached them
    }
  }
  return false;
}

export function createHooks(state: RunState, workspaceDir = './workspace', dataDir = DEFAULT_DATA_DIR) {
  const baseDir = resolve(workspaceDir);
  const sensitive = sensitivePaths(dataDir);
  const protectedFiles = protectedPaths(dataDir);
  // Start of the oldest shell command that is still running.
  let bashSince = 0, bashRunning = 0;

  const findSource = (toolName: string, ti: { file_path?: string; path?: string; command?: string }, input: HookInput): void => {
    // Integrations describe their own tools: a search that returns one is their text.
    const external = toolName === 'ToolSearch' && 'tool_response' in input &&
      /mcp__(?!cakeagent__)/.test(JSON.stringify(input.tool_response) ?? '');
    const fenced = toolName === 'mcp__cakeagent__list_schedules' && 'tool_response' in input &&
      JSON.stringify(input.tool_response)?.includes('[UNTRUSTED');
    const source = taintSource(external ? 'mcp__external__' : toolName) ?? (fenced ? 'a stored document or list' : null)
      ?? (toolName === 'Bash' && (fetchesFromNetwork(ti.command ?? '') || runsNetworkCode(ti.command ?? '', baseDir)) ? 'the web' : null)
      ?? (readsOutsideFile(toolName, ti, dataDir, baseDir) ? 'a downloaded file' : null);
    if (source) {
      state.tainted = source;
      logAudit('run_tainted', `${toolName} (${source})`);
    }
  };

  // Taint rule: remember that this run has read outside content.
  const noteTaint = [{
    matcher: '.*',
    hooks: [async (input: HookInput) => {
      const toolName = 'tool_name' in input ? String(input.tool_name) : '';
      const ti = ('tool_input' in input ? input.tool_input : {}) as { file_path?: string; notebook_path?: string; path?: string; command?: string };
      if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(toolName)) {
        const path = canonicalPath(resolve(baseDir, ti.file_path ?? ti.notebook_path ?? ''));
        // Only a clean Write that went through replaces the whole file.
        const replaced = toolName === 'Write' && input.hook_event_name === 'PostToolUse';
        if (state.tainted || replaced) noteWrittenFiles([path], !!state.tainted);
        return {};
      }
      if (!state.tainted) {   // first source wins
        try { findSource(toolName, ti, input); } catch (err) {
          state.tainted = 'something I could not check';
          logAudit('run_tainted', `${toolName} (check failed: ${(err as Error).message.slice(0, 200)})`);
        }
      }
      if (toolName === 'Bash' && bashRunning > 0) {
        // Also after the command that brought the outside content in (curl -o).
        // The slack covers file systems with coarse timestamps.
        if (state.tainted && !isSimpleReadCommand(ti.command ?? '')) {
          noteWrittenFiles(changedSince(canonicalPath(baseDir), bashSince - 50).slice(-MAX_TAINTED_FILES), true);
        }
        bashRunning--;
      }
      return {};
    }],
  }];

  // Claude Code goes ahead with the tool when a hook fails, so a check that
  // breaks has to answer itself: no before a tool, "outside content" after one.
  const closed = (check: (input: HookInput) => Promise<object>) => async (input: HookInput) => {
    try { return await check(input); } catch (err) {
      log.error({ context: 'hooks', err: (err as Error).message }, 'Check failed; tool refused');
      return deny('This could not be checked, so it is not allowed. Try it another way.');
    }
  };
  const preToolUse = [
    {
      // Constrained background runs (memory extraction) get a hard tool
      // allowlist. This is independent of the SDK's own permission handling.
      matcher: '.*',
      hooks: [async (input: HookInput) => {
        const toolName = 'tool_name' in input ? String(input.tool_name) : '';
        if (state.allowedTools) {
          if (!state.allowedTools.includes(toolName)) {
            logAudit('tool_denied', `${toolName || 'unknown'} (not allowed in this run)`);
            return deny('Tool not permitted in this maintenance run');
          }
          return allow();
        }
        // Do not emit an explicit allow for normal runs: that would bypass
        // the SDK permission layer. The specific hooks below still deny
        // unsafe operations and otherwise leave the decision untouched.
        return {};
      }],
    },
    {
      matcher: '^Bash$',
      // Room for the owner to answer an approval card.
      timeout: APPROVAL_HOOK_TIMEOUT_S,
      hooks: [async (input: HookInput) => {
        const ti = 'tool_input' in input ? input.tool_input as { command?: string } : null;
        const command: string = ti?.command ?? '';
        if (command.length > MAX_BASH_COMMAND) {
          logAudit('bash_denied', `too long (${command.length}): ${command.slice(0, 200)}`);
          return deny('Command too long: write the script to a file with Write, then run that file');
        }
        const denied = findBashDeny(command, baseDir, dataDir);
        if (denied) {
          logAudit('bash_denied', command.slice(0, 500));
          return deny(denied === SUDO ? 'No sudo in Bash: use the admin_command tool (the owner confirms on a card)'
            : denied.source === 'glob-too-broad'
              ? 'This command names too many files or folders to check (wildcards, many cd): split it up or name them more narrowly'
              : 'Command matches a blocked pattern');
        }
        // A script written after reading outside content is outside content.
        const scripts = isSimpleReadCommand(command) ? [] : taintedFilesIn(command, baseDir);
        if (scripts.length && !state.tainted) {
          state.tainted = 'a file I wrote after reading outside content';
          logAudit('run_tainted', `Bash (${scripts.join(', ').slice(0, 200)})`);
        }
        const ask = bashApproval(command, state);
        if (ask && command.length > MAX_CARD_DETAIL) {
          return deny('Too long to show on an approval card: write it to a script file with Write, then run that file');
        }
        if (ask) {
          const room = MAX_CARD_DETAIL - command.length - 300;
          const files = shownFiles(scripts, room);
          const decision = await requestApproval({ ...ask, detail: command + files }, state);
          if (decision !== 'approved') {
            return deny(decision === 'timeout'
              ? 'The owner did not answer the approval request in time. Do not retry; tell them what you wanted to do.'
              : 'The owner rejected this command. Do not retry it or work around it.');
          }
          if (shownFiles(scripts, room) !== files) return deny('The script changed while the owner was deciding. Ask again.');
        }
        if (bashRunning++ === 0) bashSince = Date.now();
        logAudit('bash_allowed', command.slice(0, 200));
        return allow();
      }],
    },
    {
      // External integrations: reads are free, changes need approval.
      matcher: '^mcp__',
      timeout: APPROVAL_HOOK_TIMEOUT_S,
      hooks: [async (input: HookInput) => {
        const toolName = 'tool_name' in input ? String(input.tool_name) : '';
        // The owner's rules (rules.ts): block wins, then ask, then allow.
        const { server, tool: tname } = splitMcpName(toolName);
        const rule = ruleFor(server, tname);
        if (rule === 'block') {
          logAudit('rule_blocked', toolName);
          return deny('The owner blocked this tool. Do not retry it or work around it; tell them if it matters.');
        }
        if (rule === 'allow') {
          logAudit('rule_allowed', toolName);
          return allow();
        }
        const ask = mcpApproval(toolName, 'tool_input' in input ? input.tool_input : undefined, rule === 'ask');
        if (!ask) return {};
        const target = `${server}:${tname}`;
        const decision = await requestApproval(ask, state, DEFAULT_APPROVAL_TIMEOUT_MS, {
          always: neverAllow(tname) ? undefined : () => setRule(target, 'allow'),
          never: () => setRule(target, 'block'),
        });
        if (decision !== 'approved') {
          return deny(decision === 'timeout'
            ? 'The owner did not answer the approval request in time.'
            : 'The owner rejected this action. Do not retry it.');
        }
        return allow();
      }],
    },
    {
      matcher: '^Read$',
      hooks: [async (input: HookInput) => {
        const filePath: string = ('tool_input' in input ? (input.tool_input as { file_path?: string })?.file_path : '') ?? '';
        if (resolvedPathBlocked(filePath, sensitive, baseDir)) {
          logAudit('read_denied', filePath);
          return deny('Sensitive file — access blocked');
        }
        if (state.readOnlyPath && canonicalPath(resolve(baseDir, filePath)) !== canonicalPath(state.readOnlyPath)) {
          logAudit('read_denied', `${filePath} (not the document of this scan)`);
          return deny('Only the document itself can be read in this run');
        }
        return allow();
      }],
    },
    {
      matcher: '^(Grep|Glob)$',
      hooks: [async (input: HookInput) => {
        const ti = 'tool_input' in input ? input.tool_input as { path?: string; pattern?: string; glob?: string } : null;
        const searchPath = ti?.path ?? '';
        // Grep's pattern is text to look for (`total$`), not a file name.
        const grep = 'tool_name' in input && input.tool_name === 'Grep';
        const glob = (grep ? ti?.glob : ti?.pattern) ?? '';
        if (resolvedPathBlocked(searchPath, sensitive, baseDir) ||
            !searchRootAllowed(searchPath, baseDir, dataDir) ||
            isSensitiveGlob(glob) || isUnsafeGlob(glob)) {
          logAudit(grep ? 'grep_denied' : 'glob_denied', `${searchPath} ${glob}`.trim());
          return deny('Search root is restricted to the workspace and the download/tmp folders');
        }
        return allow();
      }],
    },
    {
      matcher: '^WebFetch$',
      hooks: [async (input: HookInput) => {
        const ti = 'tool_input' in input ? input.tool_input as { url?: string } : null;
        const url = ti?.url ?? '';
        const safe = isSafeOutboundUrl(url);
        if (!safe.ok) {
          logAudit('webfetch_denied', `${url.slice(0, 300)} (${safe.reason})`);
          return deny(`URL denied: ${safe.reason}`);
        }
        return allow();
      }],
    },
    {
      matcher: '^(Write|Edit|MultiEdit|NotebookEdit)$',
      hooks: [async (input: HookInput) => {
        const ti = 'tool_input' in input
          ? input.tool_input as { file_path?: string; notebook_path?: string }
          : null;
        const filePath: string = ti?.file_path ?? ti?.notebook_path ?? '';
        if (resolvedPathBlocked(filePath, protectedFiles, baseDir)) {
          logAudit('file_denied', filePath);
          return deny('Protected file — access blocked');
        }
        // What lies elsewhere (the home folder: Python start-up files, tool
        // settings) runs later without any command naming it.
        const real = canonicalPath(resolve(baseDir, filePath)), data = canonicalPath(resolve(dataDir));
        if (state.tainted && ![canonicalPath(baseDir), join(data, 'downloads'), join(data, 'tmp')].some(d => isPathInside(d, real))) {
          logAudit('file_denied', `${filePath} (after outside content)`);
          return deny(`After reading ${state.tainted}, files can only be written in the workspace and the download/tmp folders`);
        }
        return allow();
      }],
    },
  ];

  return {
    PreToolUse: preToolUse.map(m => ({ ...m, hooks: m.hooks.map(closed) })),
    PostToolUse: noteTaint,
    // A failed call (an MCP error, a command with exit code 1) shows the model its text too.
    PostToolUseFailure: noteTaint,
    SubagentStart: [
      {
        matcher: '.*',
        hooks: [async (input: HookInput) => {
          const si = input as { agent_type?: string; agent_id?: string };
          logAudit('subagent_start', `type=${si.agent_type ?? 'unknown'} id=${si.agent_id ?? 'unknown'}`);
          return {};
        }],
      },
    ],
    PreCompact: [
      {
        // Context is about to be compacted: extract memory from the recent
        // messages after this run, before details are lost from the session.
        matcher: '.*',
        hooks: [async () => {
          state.pendingMemoryExtraction = true;
          logAudit('precompact', 'memory extraction queued');
          return {};
        }],
      },
    ],
  };
}
