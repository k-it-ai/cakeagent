// Memory v2: small topic files plus an index that code builds from them.
//
//   data/memory/profile.md   who the owner is, how to address them (always shown in full)
//   data/memory/<topic>.md   one subject each: "travel", "health", "work-acme", …
//
// Each topic starts with a one-line summary ("> …"), then dated bullet facts.
// The [MEMORY] block in every prompt is the index: the profile plus one line
// per topic. The agent reads a topic in full with read_memory when it needs
// it. Because code writes the index, it cannot drift or grow unbounded.

import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, openSync, fstatSync, readFileSync, closeSync, constants } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from './store.js';
import { sanitizeMemory } from './types.js';

export const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_TOPIC_BYTES = 8 * 1024;
export const MAX_PROFILE_BYTES = 2 * 1024;
export const MAX_TOPICS = 80;
const MAX_SUMMARY = 120;

export interface TopicInfo { topic: string; summary: string; facts: number; updated: string; bytes: number }

export function memoryDir(dataDir: string): string {
  const dir = join(dataDir, 'memory');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error('data/memory is a symlink');
  return dir;
}

export function normalizeTopic(raw: string): string | null {
  const t = raw.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '').slice(0, 40);
  return TOPIC_RE.test(t) ? t : null;
}

function readNoFollow(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function parse(content: string): { summary: string; body: string } {
  const lines = content.split('\n');
  if (lines[0]?.startsWith('> ')) return { summary: lines[0].slice(2).trim(), body: lines.slice(1).join('\n').trim() };
  return { summary: '', body: content.trim() };
}

function render(summary: string, body: string): string {
  return `> ${summary.replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY)}\n${body.trim()}\n`;
}

export function readTopic(dataDir: string, topic: string): string | null {
  const t = normalizeTopic(topic);
  if (!t) return null;
  const raw = readNoFollow(join(memoryDir(dataDir), `${t}.md`));
  return raw === null ? null : sanitizeMemory(raw);
}

export function listTopics(dataDir: string): TopicInfo[] {
  const dir = memoryDir(dataDir);
  const out: TopicInfo[] = [];
  for (const name of readdirSync(dir).sort()) {
    const m = /^([a-z0-9][a-z0-9-]{0,39})\.md$/.exec(name);
    if (!m) continue;
    const raw = readNoFollow(join(dir, name));
    if (raw === null) continue;
    const { summary, body } = parse(sanitizeMemory(raw));
    const dates = body.match(/\((\d{4}-\d{2}-\d{2})\)/g) ?? [];
    out.push({
      topic: m[1]!,
      summary,
      facts: body.split('\n').filter(l => l.trim().startsWith('- ')).length,
      updated: dates.length ? dates[dates.length - 1]!.slice(1, -1) : '',
      bytes: Buffer.byteLength(raw, 'utf-8'),
    });
  }
  return out;
}

/**
 * Lines across all topics that contain every word of the query (case and
 * accents ignored). At most `limit` hits, each "topic: line".
 */
export function searchMemory(dataDir: string, query: string, limit = 30): string[] {
  const fold = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const words = fold(query).split(/\s+/).filter(w => w.length > 1).slice(0, 8);
  if (!words.length) return [];
  const hits: string[] = [];
  for (const { topic } of listTopics(dataDir)) {
    const text = readTopic(dataDir, topic) ?? '';
    for (const line of text.split('\n')) {
      const l = fold(line);
      if (line.trim() && words.every(w => l.includes(w) || fold(topic).includes(w))) {
        hits.push(`${topic}: ${line.replace(/^>\s*/, '').trim()}`.slice(0, 300));
        if (hits.length >= limit) return hits;
      }
    }
  }
  return hits;
}

export type WriteResult = { ok: true; message: string } | { ok: false; message: string };

/** Append one or more facts to a topic. Creating a topic needs a summary. */
export function remember(dataDir: string, topicRaw: string, fact: string, summary?: string, today = new Date()): WriteResult {
  const topic = normalizeTopic(topicRaw);
  if (!topic) return { ok: false, message: 'Topic must be a short slug like "travel" or "work-acme".' };
  const clean = sanitizeMemory(fact).trim();
  if (!clean) return { ok: false, message: 'Nothing to remember after removing unsafe content.' };
  const date = today.toISOString().slice(0, 10);
  const bullets = clean.split('\n').map(l => l.trim()).filter(Boolean)
    .map(l => `- ${l.replace(/^[-*]\s*/, '')} (${date})`).join('\n');

  const existing = readTopic(dataDir, topic);
  let next: string;
  if (existing === null) {
    if (listTopics(dataDir).length >= MAX_TOPICS) {
      return { ok: false, message: `There are already ${MAX_TOPICS} topics. Merge some with rewrite_memory first.` };
    }
    const s = summary?.trim() || (topic === 'profile' ? 'Who the owner is and how to address them' : '');
    if (!s) return { ok: false, message: `"${topic}" is a new topic: give a one-line summary of what it holds.` };
    next = render(s, bullets);
  } else {
    const { summary: old, body } = parse(existing);
    next = render(summary?.trim() || old || topic, `${body}\n${bullets}`);
  }
  const cap = topic === 'profile' ? MAX_PROFILE_BYTES : MAX_TOPIC_BYTES;
  if (Buffer.byteLength(next, 'utf-8') > cap) {
    return { ok: false, message: `Topic "${topic}" is full (${cap} bytes). Condense it with rewrite_memory first.` };
  }
  writeAtomic(join(memoryDir(dataDir), `${topic}.md`), next);
  return { ok: true, message: `Remembered under "${topic}".` };
}

/** Replace a topic (condense, correct). Empty content deletes it. */
export function rewriteTopic(dataDir: string, topicRaw: string, content: string, summary?: string): WriteResult {
  const topic = normalizeTopic(topicRaw);
  if (!topic) return { ok: false, message: 'Invalid topic name.' };
  const path = join(memoryDir(dataDir), `${topic}.md`);
  const clean = sanitizeMemory(content).trim();
  if (!clean) {
    if (existsSync(path)) unlinkSync(path);
    return { ok: true, message: `Forgot topic "${topic}".` };
  }
  const old = readTopic(dataDir, topic);
  const parsed = parse(clean);
  const s = summary?.trim() || parsed.summary || (old ? parse(old).summary : '');
  if (!s) return { ok: false, message: 'Give a one-line summary for this topic.' };
  const next = render(s, parsed.body);
  const cap = topic === 'profile' ? MAX_PROFILE_BYTES : MAX_TOPIC_BYTES;
  if (Buffer.byteLength(next, 'utf-8') > cap) return { ok: false, message: `Too long for "${topic}" (max ${cap} bytes). Condense further or split into topics.` };
  writeAtomic(path, next);
  return { ok: true, message: `Rewrote "${topic}".` };
}

/** The [MEMORY] block: profile in full, then one line per topic. */
export function buildIndex(dataDir: string): string {
  const topics = listTopics(dataDir);
  const parts: string[] = [];
  const profile = topics.find(t => t.topic === 'profile') ? readTopic(dataDir, 'profile') : null;
  if (profile) parts.push(`## Profile\n${parse(profile).body}`);
  const rest = topics.filter(t => t.topic !== 'profile');
  if (rest.length) {
    parts.push('## Topics (read_memory for details)\n' + rest.map(t =>
      `- ${t.topic} — ${t.summary || '(no summary)'} [${t.facts} facts${t.updated ? `, ${t.updated}` : ''}]`).join('\n'));
  }
  return parts.join('\n\n');
}

/** One-time move from the single memory.md file. Keeps the old file as memory.md.v1. */
export function migrateLegacyMemory(dataDir: string): boolean {
  const legacy = join(dataDir, 'memory.md');
  const dir = memoryDir(dataDir);
  if (readdirSync(dir).some(n => n.endsWith('.md'))) return false;
  const raw = readNoFollow(legacy);
  if (!raw?.trim()) return false;
  const clean = sanitizeMemory(raw).trim();
  // Keep the newest part if the old file is larger than one topic allows.
  const body = Buffer.byteLength(clean, 'utf-8') > MAX_TOPIC_BYTES - 200
    ? clean.slice(-(MAX_TOPIC_BYTES - 400)) : clean;
  writeAtomic(join(dir, 'general.md'), render('Notes from before topics existed — sort into topics during the nightly review', body));
  renameSync(legacy, `${legacy}.v1`);
  return true;
}
