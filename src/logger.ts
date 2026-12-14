/** Minimal structured logger: JSON lines to stdout/stderr, no dependencies.
 * Levels: debug, info, warn, error (LOG_LEVEL, default info).
 * Use `log.info({ key: val }, 'message')`. Known secret shapes in the message
 * and in string fields are redacted before anything is written. */

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const levelOrder: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const envLevel = (process.env.LOG_LEVEL ?? '').toLowerCase();
const currentLevel: LogLevel = envLevel in levelOrder ? envLevel as LogLevel : 'info';

// Known API-key prefixes, and "key = value" pairs with a long value. Only the
// secret span is replaced, so the line stays diagnostic.
const SECRET_SUBSTRING_RE = /(sk-ant-[a-zA-Z0-9_-]{20,}|sk-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9_-]{20,}|gho_[a-zA-Z0-9_-]{20,}|glpat-[a-zA-Z0-9_-]{20,}|xox[bpoas]-[a-zA-Z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{20,})/g;
const KV_SECRET_RE = /(api[_-]?key|token|secret|password|authorization|bearer)(\s*[=:]\s*)(\S{16,})/ig;

export function redactSecrets(s: string): string {
  if (!s) return s;
  return s
    .replace(SECRET_SUBSTRING_RE, '[REDACTED]')
    .replace(KV_SECRET_RE, (_m, k, sep) => `${k}${sep}[REDACTED]`);
}

function clean(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return redactSecrets(v);
  if (depth > 3 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(x => clean(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, depth + 1)]));
}

function write(level: LogLevel, fields: Record<string, unknown> | string, message?: string): void {
  if (levelOrder[level] < levelOrder[currentLevel]) return;
  const [msg, f] = typeof fields === 'string' ? [fields, undefined] : [message ?? '', fields];
  const entry: Record<string, unknown> = { timestamp: new Date().toISOString(), level, message: redactSecrets(msg) };
  if (f && Object.keys(f).length > 0) entry.fields = clean(f);
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else if (level === 'info') console.info(line);
  else console.debug(line);
}

export const log = {
  debug: (fields: Record<string, unknown> | string, message?: string) => write('debug', fields, message),
  info: (fields: Record<string, unknown> | string, message?: string) => write('info', fields, message),
  warn: (fields: Record<string, unknown> | string, message?: string) => write('warn', fields, message),
  error: (fields: Record<string, unknown> | string, message?: string) => write('error', fields, message),
};
