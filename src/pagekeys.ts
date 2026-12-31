// Keys a web page shows (a new API key, a 2FA setup key, recovery codes) are
// taken out of the text before the model reads it. It gets a number instead,
// "[hidden key 2]", and hands that number to a tool that stores the value.
//
// Recognised by shape, so not perfect: a short or unusual key passes. What
// looks like a key but is not (a long order id) is hidden too, which costs
// nothing but its text.

import { parseTotp } from './totp.js';

// One pass, first match wins. Page text is hostile: a long token can only
// start where no token character comes before, so each is read once.
const PARTS = new RegExp([
  /otpauth:\/\/[^\s"'<>)\]]+/,
  /https?:\/\/[^\s"'<>)\]]+/,
  /(?<![\w-])[A-Z2-7]{4}(?:[ \u00A0-][A-Z2-7]{4}){3,31}(?:[ \u00A0-][A-Z2-7]{1,3})?(?!\w)/,   // JBSW Y3DP …
  /(?<![\w-])[a-z2-7]{4}(?:[ \u00A0-][a-z2-7]{4}){3,31}(?!\w)/,
  /(?<![\w@.+/-])[\w+/-]{16,}={0,2}(?:\.[\w-]{4,}){0,2}(?![\w@])/,
].map(r => r.source).join('|'), 'g');

/** Web addresses are left alone, except the kinds that are a key themselves: whoever has one can post or read there. */
const SECRET_URL = /^https?:\/\/(?:hooks\.slack\.com\/|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/|hooks\.zapier\.com\/|[\w.-]+\.webhook\.office\.com\/|outlook\.office\.com\/webhook|chat\.googleapis\.com\/v1\/spaces\/|maker\.ifttt\.com\/\S*\/key\/|api\.telegram\.org\/bot|calendar\.google\.com\/calendar\/ical\/\S+\/private-|[^\s\/:@]+:[^\s\/@]+@)/i;

/** "this code abcd efgh … into your": words of four letters around a key in groups of four. */
const WORD = /^(?:this|that|your|with|into|onto|type|code|here|text|from|save|copy|scan|then|when|once|also|next|open|back|done|keys|will|must|only|dies|dein|oder|hier|wert|dann|wenn|nach|eine|dort)$/i;
const GROUPED = /^[a-z2-7]{4}(?:[ \u00A0-][a-z2-7]{1,4})+$/i;

/** Where in a match the key is: the longest stretch without such a word. */
function keyIn(part: string): [number, number] {
  if (!GROUPED.test(part)) return [0, part.length];
  let best: [number, number] = [0, 0], start = 0;
  for (let i = 0; i <= part.length; i += 5) {
    if (i + 4 < part.length && !WORD.test(part.slice(i, i + 4))) continue;
    const end = i + 4 >= part.length && !WORD.test(part.slice(i)) ? part.length : i - 1;
    if (end - start > best[1] - best[0]) best = [start, end];
    start = i + 5;
  }
  return best;
}

/** Also an address that carries a key: the picture of a 2FA code, a link with a token. */
function secretUrl(url: string): boolean {
  if (SECRET_URL.test(url) || /otpauth(?::|%(?:25)*3a)/i.test(url)) return true;
  const value = /[?&#](?:secret|api_?key|access_token)=([^&#]+)/i.exec(url)?.[1];
  return !!value && isKey(value, false);
}

const SETUP_TALK = /authenticat|\b2fa\b|(?:two|multi|2)[ -]?(?:factor|step)|(?:setup|secret) key|zwei[ -]?(?:faktor|stufen)|schlüssel|двухфактор|двухэтап|ключ/i;
const RECOVERY_TALK = /(?:recovery|backup|rescue|scratch|emergency|wiederherstellung|sicherung|notfall|ersatz|резервн|восстановлени)[^\n]{0,30}(?:code|schlüssel|код)/i;
const RECOVERY_CODE = /(?<![\w-])(?:[A-Za-z0-9]{8,16}|[A-Za-z0-9]{4,8}(?:-[A-Za-z0-9]{4,8}){1,5}|\d{4} \d{4})(?![\w-])/g;

/** Not "Download" or "Continue" under the codes. */
const LONE_CODE = /^(?![A-Z][a-z]+$)(?:[A-Za-z0-9]{8,16}|[A-Za-z0-9]{4,8}(?:-[A-Za-z0-9]{4,8}){1,5})$/;

const PREFIX = /^(?:sk|pk|rk|gh[a-z]|github|glpat|xox[a-z]|hf|re|whsec|key|api|token|secret|npm|dop|shpat)[-_]|^(?:AKIA|ASIA|AIza|SG)/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

const kindsIn = (s: string) => [/[a-z]/, /[A-Z]/, /\d/].filter(r => r.test(s)).length;

function isKey(s: string, setupTalk: boolean): boolean {
  if (UUID.test(s)) return true;
  // A setup key: letters and 2–7 only, in one case.
  const flat = s.replace(/[\s-]/g, '');
  if (parseTotp(s) && /[A-Za-z]/.test(flat) && (flat === flat.toUpperCase() || (setupTalk && flat === flat.toLowerCase()))) {
    if (/[2-7]/.test(flat) || (setupTalk && flat === flat.toUpperCase())) return true;
  }
  if (/[\s\u00A0]/.test(s) || IBAN.test(s)) return false;
  // With slashes it is more often an address on the site than a base64 key.
  if (/[+/]/.test(s)) return s.length >= 32 && !s.startsWith('/') && kindsIn(s) === 3 && !/[-_]/.test(s);
  // The longest stretch without separators: "the-best-hotels-2026" has none.
  const run = s.split(/[-_.=]/).reduce((a, b) => (b.length > a.length ? b : a), '');
  if (PREFIX.test(s)) return run.length >= 16 && (kindsIn(run) === 3 || (kindsIn(run) === 2 && run.length >= 20));
  // base64url: "-" and "_" can fall anywhere. In names and titles most parts are plain words or numbers.
  if (s.length >= 32 && kindsIn(s) === 3) {
    const mixed = s.split(/[-_.=]/).filter(p => (/\d/.test(p) && /[a-z]/i.test(p)) || /[a-z][A-Z]/.test(p)).join('');
    if (mixed.length >= s.length * 0.7) return true;
  }
  return s.length >= 20 && run.length >= 16 && (kindsIn(run) === 3 || (/\d/.test(run) && /[a-z]/i.test(run) && run.length >= 24));
}

/** Next to 2FA wording also a setup key in groups of 5 to 8, with wider gaps or one group per line. */
const GROUPS = /(?<![\w-])(?:[A-Z2-7]{4,8}(?:[ \u00A0-]{1,3}|[ \t]?\r?\n[ \t]?)){1,16}[A-Z2-7]{1,8}(?![\w-])/g;
function isGroupedKey(m: string): boolean {
  const groups = m.split(/[\s\u00A0-]+/);
  const size = groups[0]!.length, last = groups.pop()!;
  return groups.every(g => g.length === size) && last.length <= size && /[2-7]/.test(m) && !!parseTotp(m);
}

/** The text with every key replaced; `remember` stores a value and returns its number. */
export function hideKeys(text: string, remember: (value: string) => number): string {
  const setupTalk = SETUP_TALK.test(text);
  const out = text.replace(PARTS, part => {
    if (/^https?:/.test(part)) return secretUrl(part) ? `[hidden key ${remember(part)}]` : part;
    const [from, to] = keyIn(part);
    const m = part.slice(from, to);
    const setup = m.startsWith('otpauth:') || (setupTalk && isKey(m, true) && !!parseTotp(m));
    return setup || isKey(m, setupTalk) ? `${part.slice(0, from)}[hidden ${setup ? '2FA setup ' : ''}key ${remember(m)}]${part.slice(to)}` : part;
  });
  const all = setupTalk ? out.replace(GROUPS, m => (isGroupedKey(m) ? `[hidden 2FA setup key ${remember(m.replace(/\s+/g, ' '))}]` : m)) : out;
  return RECOVERY_TALK.test(text) ? hideRecoveryCodes(all) : all;
}

/** Codes with a digit anywhere; those of letters only where a line holds nothing else and a second one looks the same. */
function hideRecoveryCodes(text: string): string {
  const only = (line: string) => {
    const words = line.replace(/^.*:\s/, '').split(/[\s|,;"'•*]+/).filter(w => w && !/^(?:-|\d{1,2}[.)]?)$/.test(w));
    return words.every(w => LONE_CODE.test(w)) ? words : [];
  };
  const shape = (w: string) => w.replace(/[^-]/g, 'x');
  const seen = new Map<string, Set<string>>();
  const lines = text.split('\n');
  for (const w of lines.flatMap(only)) seen.set(shape(w), (seen.get(shape(w)) ?? new Set()).add(w));
  return lines.map(line => {
    const lone = new Set(only(line).filter(w => seen.get(shape(w))!.size > 1));
    return line.replace(RECOVERY_CODE, m => (/\d/.test(m) || lone.has(m) ? '[hidden recovery code]' : m));
  }).join('\n');
}

/** Whether anything would be hidden; for a picture also a 2FA code to scan. */
export function showsKeys(text: string, picture = false): boolean {
  return hideKeys(text, () => 0) !== text || (picture && SETUP_TALK.test(text) && /\bqr\b|\bscan/i.test(text));
}
