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
  /https?:\/\/[^\s"'<>)\]]+/,                                                              // left alone
  /(?<![\w-])[A-Z2-7]{4}(?:[ \u00A0-][A-Z2-7]{4}){3,31}(?:[ \u00A0-][A-Z2-7]{1,3})?(?!\w)/,   // JBSW Y3DP …
  /(?<![\w-])[a-z2-7]{4}(?:[ \u00A0-][a-z2-7]{4}){3,31}(?!\w)/,
  /(?<![\w@.+/-])[\w+/-]{16,}={0,2}(?:\.[\w-]{4,}){0,2}(?![\w@])/,
].map(r => r.source).join('|'), 'g');

/** "enter this code abcd efgh …": words of four letters in front of a key in groups of four. */
const WORDS_BEFORE = /^(?:(?:this|that|your|with|into|type|code|here|text|from|save|copy|then|also|dies|dein|oder|hier|wert)[ \u00A0-])+/i;

const SETUP_TALK = /authenticat|\b2fa\b|(?:two|multi|2)[ -]?(?:factor|step)|(?:setup|secret) key|zwei[ -]?(?:faktor|stufen)|schlüssel|двухфактор|двухэтап|ключ/i;
const RECOVERY_TALK = /(?:recovery|backup|rescue|scratch|emergency|wiederherstellung|sicherung|notfall|ersatz|резервн|восстановлени)[^\n]{0,30}(?:code|schlüssel|код)/i;
const RECOVERY_CODE = /(?<![\w-])(?:[A-Za-z0-9]{8,16}|[A-Za-z0-9]{4,8}(?:-[A-Za-z0-9]{4,8}){1,5}|\d{4} \d{4})(?![\w-])/g;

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
  return s.length >= 20 && run.length >= 16 && (kindsIn(run) === 3 || (/\d/.test(run) && /[a-z]/i.test(run) && run.length >= 24));
}

/** The text with every key replaced; `remember` stores a value and returns its number. */
export function hideKeys(text: string, remember: (value: string) => number): string {
  const setupTalk = SETUP_TALK.test(text);
  const out = text.replace(PARTS, part => {
    if (/^https?:/.test(part)) return part;
    const words = WORDS_BEFORE.exec(part)?.[0] ?? '';
    const m = part.slice(words.length);
    const setup = m.startsWith('otpauth:') || (setupTalk && isKey(m, true) && !!parseTotp(m));
    return setup || isKey(m, setupTalk) ? `${words}[hidden ${setup ? '2FA setup ' : ''}key ${remember(m)}]` : part;
  });
  return RECOVERY_TALK.test(text) ? out.replace(RECOVERY_CODE, m => (/\d/.test(m) ? '[hidden recovery code]' : m)) : out;
}

/** Whether anything would be hidden; for a picture also a 2FA code to scan. */
export function showsKeys(text: string, picture = false): boolean {
  return hideKeys(text, () => 0) !== text || (picture && SETUP_TALK.test(text) && /\bqr\b|\bscan/i.test(text));
}
