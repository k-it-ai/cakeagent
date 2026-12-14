// The owner's task list: one table for three kinds of open loops.
//   todo     — something to do (by the owner or by me)
//   waiting  — waiting on someone else (a reply, an offer, a refund)
//   promised — the owner promised someone something
// The agent adds them from the chat and from mail; the morning brief nudges
// what is due and what has gone quiet; /tasks shows the list with buttons.
// Titles are plain text, capped, and never executed.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { randomBytes } from 'node:crypto';
import { getDb, getKv, setKv, logAudit, checkRateLimit } from './store.js';
import type { Button } from './types.js';
import type { RunState } from './types.js';

export const TASK_KINDS = ['todo', 'waiting', 'promised'] as const;
export type TaskKind = typeof TASK_KINDS[number];

export interface Task {
  id: number;
  kind: TaskKind;
  title: string;
  who: string | null;
  due: string | null;
  source: string | null;
  status: 'open' | 'done';
  createdAt: number;
  doneAt: number | null;
}

const MAX_OPEN = 200;
/** A "waiting" task this old without news counts as gone quiet. */
export const QUIET_DAYS = 3;

const ready = new WeakSet<object>();
function db() {
  const d = getDb();
  if (!ready.has(d)) {
    d.exec(`CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, title TEXT NOT NULL, who TEXT, due TEXT, source TEXT,
      status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, done_at INTEGER)`);
    d.exec('CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, due)');
    ready.add(d);
  }
  return d;
}

const ROW = 'id, kind, title, who, due, source, status, created_at AS createdAt, done_at AS doneAt';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const clean = (s: string | undefined, max: number) => s ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) || null : null;

export function validDay(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function addTask(t: { kind: TaskKind; title: string; who?: string; due?: string; source?: string }, now = Date.now()): Task | string {
  const title = clean(t.title, 200);
  if (!title) return 'A task needs a title.';
  if (t.due && !validDay(t.due)) return 'due must be YYYY-MM-DD.';
  const open = (db().prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'open'").get() as { n: number }).n;
  if (open >= MAX_OPEN) return `There are already ${MAX_OPEN} open tasks. Close some first.`;
  // The same open task twice (e.g. from the chat and from the mail) is one task.
  const dup = db().prepare(`SELECT ${ROW} FROM tasks WHERE status = 'open' AND kind = ? AND lower(title) = lower(?)`).get(t.kind, title) as Task | undefined;
  if (dup) return dup;
  const info = db().prepare('INSERT INTO tasks (kind, title, who, due, source, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(t.kind, title, clean(t.who, 80), t.due ?? null, clean(t.source, 200), now);
  logAudit('task_added', `#${info.lastInsertRowid} ${t.kind} ${title.slice(0, 80)}`);
  return getTask(Number(info.lastInsertRowid))!;
}

export function getTask(id: number): Task | null {
  return (db().prepare(`SELECT ${ROW} FROM tasks WHERE id = ?`).get(id) as Task | undefined) ?? null;
}

export function listTasks(status: 'open' | 'done' = 'open', limit = 100): Task[] {
  const order = status === 'open' ? "CASE WHEN due IS NULL THEN 1 ELSE 0 END, due, created_at" : 'done_at DESC';
  return db().prepare(`SELECT ${ROW} FROM tasks WHERE status = ? ORDER BY ${order} LIMIT ?`).all(status, limit) as Task[];
}

export function completeTask(id: number, now = Date.now()): Task | null {
  const r = db().prepare("UPDATE tasks SET status = 'done', done_at = ? WHERE id = ? AND status = 'open'").run(now, id);
  if (!r.changes) return null;
  logAudit('task_done', `#${id}`);
  return getTask(id);
}

export function updateTask(id: number, f: { title?: string; due?: string | null; kind?: TaskKind; who?: string }): Task | string {
  const t = getTask(id);
  if (!t || t.status !== 'open') return 'No open task with that id.';
  if (f.due && !validDay(f.due)) return 'due must be YYYY-MM-DD.';
  const title = f.title !== undefined ? clean(f.title, 200) : t.title;
  if (!title) return 'A task needs a title.';
  db().prepare('UPDATE tasks SET title = ?, due = ?, kind = ?, who = ? WHERE id = ?').run(
    title, f.due === undefined ? t.due : f.due, f.kind ?? t.kind, f.who !== undefined ? clean(f.who, 80) : t.who, id);
  return getTask(id)!;
}

function isoDay(t: Date): string {
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

/** Push a task's date out by `days` from today (the 💤 button). */
export function snoozeTask(id: number, days = 3, now = new Date()): Task | null {
  const r = updateTask(id, { due: isoDay(new Date(now.getTime() + days * 86400_000)) });
  return typeof r === 'string' ? null : r;
}

const ICON: Record<TaskKind, string> = { todo: '✅', waiting: '⏳', promised: '🤝' };

export function taskLine(t: Task, now = new Date()): string {
  const today = isoDay(now);
  const due = t.due ? (t.due < today ? ` · ⚠️ overdue since ${t.due}` : t.due === today ? ' · today' : ` · ${t.due}`) : '';
  const who = t.who ? (t.kind === 'waiting' ? ` (from ${t.who})` : t.kind === 'promised' ? ` (to ${t.who})` : ` (${t.who})`) : '';
  const quiet = t.kind === 'waiting' && !t.due && now.getTime() - t.createdAt > QUIET_DAYS * 86400_000
    ? ` · quiet for ${Math.floor((now.getTime() - t.createdAt) / 86400_000)} days` : '';
  return `${ICON[t.kind]} #${t.id} ${t.title}${who}${due}${quiet}`;
}

/** What the brief should bring up: due/overdue, and waiting loops gone quiet. */
export function needsNudge(now = new Date()): Task[] {
  const today = isoDay(now);
  return listTasks('open', 200).filter(t =>
    (t.due !== null && t.due <= today) ||
    (t.kind === 'waiting' && t.due === null && now.getTime() - t.createdAt > QUIET_DAYS * 86400_000));
}

/** /tasks: grouped text plus one row of buttons per task (max 15). */
export function tasksView(now = new Date()): { text: string; buttons: Array<Array<{ text: string; data: string }>> } {
  const open = listTasks('open', 100);
  if (!open.length) return { text: 'Nothing open. Tell me what to keep track of — e.g. "remind me to call the landlord on Friday" or "I\'m waiting for Bob\'s offer".', buttons: [] };
  const groups: Array<[TaskKind, string]> = [['todo', 'To do'], ['promised', 'You promised'], ['waiting', 'Waiting on others']];
  const parts: string[] = [];
  for (const [k, label] of groups) {
    const ts = open.filter(t => t.kind === k);
    if (ts.length) parts.push(`*${label}*\n${ts.map(t => taskLine(t, now)).join('\n')}`);
  }
  const buttons = open.slice(0, 15).map(t => [
    { text: `✓ #${t.id} ${t.title}`.slice(0, 40), data: `tk:${t.id}:d` },
    { text: '💤 3 days', data: `tk:${t.id}:s` },
  ]);
  const more = open.length > 15 ? `\n…buttons for the first 15 of ${open.length}.` : '';
  return { text: parts.join('\n\n') + more, buttons };
}

export function handleTaskButton(data: string, now = new Date()): string {
  const m = /^tk:(\d{1,9}):([ds])$/.exec(data);
  if (!m) return 'Unknown action.';
  const id = Number(m[1]);
  if (m[2] === 'd') return completeTask(id) ? `Done: #${id}.` : 'Already closed.';
  const t = snoozeTask(id, 3, now);
  return t ? `#${id} moved to ${t.due}.` : 'Already closed.';
}

// --- Ideas (morning brief) -------------------------------------------------------
// 1–3 suggestions with a ➕ button each; a tap puts it on the list.

let ideaSender: ((text: string, buttons: Button[][]) => Promise<unknown>) | null = null;
export function initIdeas(send: typeof ideaSender): void { ideaSender = send; }

export interface Idea { title: string; why?: string; due?: string }
type IdeaCard = [id: string, ideas: Array<{ title: string; due: string | null }>];
const ideaCards = (): IdeaCard[] => JSON.parse(getKv('ideas') ?? '[]') as IdeaCard[];

export async function offerIdeas(ideas: Idea[]): Promise<string> {
  if (!ideaSender) return 'Ideas need the Telegram chat.';
  const list = ideas.slice(0, 3).map(i => ({ title: clean(i.title, 120), why: clean(i.why, 200), due: i.due && validDay(i.due) ? i.due : null }))
    .filter((i): i is { title: string; why: string | null; due: string | null } => !!i.title);
  if (!list.length) return 'No usable ideas.';
  if (!checkRateLimit('ideas_card', 3, 86_400_000)) return 'Enough ideas for today (3 cards max).';
  const id = randomBytes(4).toString('hex');
  // One KV entry holds the last 10 cards, so old cards expire on their own.
  setKv('ideas', JSON.stringify([...ideaCards().slice(-9), [id, list]]));
  const text = `💡 *Ideas*\n${list.map((i, n) => `${n + 1}. ${i.title}${i.why ? ` — ${i.why}` : ''}`).join('\n')}`;
  await ideaSender(text, [list.map((_, n) => ({ text: `➕ ${n + 1} to my list`, data: `id:${id}:${n}` }))]);
  return 'Shown with ➕ buttons.';
}

export function handleIdeaButton(data: string): string {
  const m = /^id:([0-9a-f]{8}):([0-2])$/.exec(data);
  const card = m ? ideaCards().find(([k]) => k === m[1])?.[1] : undefined;
  if (!m || !card) return 'This idea has expired.';
  const idea = card[Number(m[2])];
  if (!idea) return 'Unknown idea.';
  const t = addTask({ kind: 'todo', title: idea.title, due: idea.due ?? undefined, source: 'idea' });
  return typeof t === 'string' ? t : `On your list as #${t.id}.`;
}

// --- Agent tools ---------------------------------------------------------------------

export function taskTools(state: RunState): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  const mainOnly = () => state.currentGroupFolder === 'main' ? null : text('Tasks are only available in the main chat.');
  return [
    tool(
      'task_add',
      'Keep track of an open loop for the owner. kind: todo (something to do), waiting (waiting on someone: a reply, an offer, a refund), ' +
      'promised (the owner promised someone something). Add one when the owner says so, or when a message or mail clearly creates one ' +
      '("I\'ll send it by Friday", "we will get back to you within 5 days"). Do not add vague or duplicate items. Tell the owner in a few words.',
      {
        kind: z.enum(TASK_KINDS),
        title: z.string().min(2).max(200).describe('Short, concrete: "Send Anna the contract", "Refund from Lufthansa"'),
        who: z.string().max(80).optional().describe('The other person or company, if any'),
        due: z.string().optional().describe('YYYY-MM-DD, if there is a date'),
        source: z.string().max(200).optional().describe('Where it came from: "chat", "mail from Anna, 12 Dec"'),
      },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        const r = addTask(a);
        return text(typeof r === 'string' ? r : `Tracked: ${taskLine(r)}`);
      },
    ),
    tool(
      'offer_ideas',
      'Suggest 1–3 concrete, useful ideas to the owner (morning brief, or when they ask what to do): each gets a ➕ button that puts it on their task list. ' +
      'Good ideas fit their memory, calendar and open tasks ("Book the dentist — last check was a year ago", "Weekend: the market in the old town is on"). Skip if you have nothing good.',
      {
        ideas: z.array(z.object({
          title: z.string().min(3).max(120),
          why: z.string().max(200).optional(),
          due: z.string().optional().describe('YYYY-MM-DD if it has a date'),
        })).min(1).max(3),
      },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        return text(await offerIdeas(a.ideas));
      },
    ),
    tool(
      'task_list',
      'The owner\'s open tasks (or recently done ones). Each line has the id for task_done / task_update.',
      { status: z.enum(['open', 'done']).optional() },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        const rows = listTasks(a.status ?? 'open', 60);
        return text(rows.length ? rows.map(t => taskLine(t)).join('\n') : 'No tasks.');
      },
    ),
    tool(
      'task_done',
      'Close a task (done, answered, no longer needed).',
      { id: z.number().int().positive() },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        return text(completeTask(a.id) ? `Closed #${a.id}.` : 'No open task with that id.');
      },
    ),
    tool(
      'task_update',
      'Change a task: new title, date (YYYY-MM-DD, or empty to clear), kind or person.',
      {
        id: z.number().int().positive(),
        title: z.string().min(2).max(200).optional(),
        due: z.string().optional(),
        kind: z.enum(TASK_KINDS).optional(),
        who: z.string().max(80).optional(),
      },
      async (a) => {
        const deny = mainOnly(); if (deny) return deny;
        const r = updateTask(a.id, { ...a, due: a.due === '' ? null : a.due });
        return text(typeof r === 'string' ? r : `Updated: ${taskLine(r)}`);
      },
    ),
  ];
}
