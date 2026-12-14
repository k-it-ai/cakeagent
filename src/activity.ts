// /memory and /activity: what I know and what I did, at a glance, with
// buttons. Owner's main chat only (index.ts restricts the commands and all
// callbacks to the main chat). Pure functions over memory files, the audit
// log and the schedule table.

import { listTopics, readTopic, rewriteTopic, TOPIC_RE } from './memory.js';
import { listAuditEvents, getAllSchedules } from './store.js';
import { cronToHuman } from './cron.js';
import type { Button } from './types.js';

type View = { text: string; buttons: Button[][] };

// --- /memory --------------------------------------------------------------------

export function memoryView(dataDir: string): View {
  const topics = listTopics(dataDir);
  if (!topics.length) return { text: 'I don\'t remember anything yet. Tell me about yourself — or say "remember …".', buttons: [] };
  const lines = topics.map(t => `• *${t.topic}* — ${t.summary || '(no summary)'} · ${t.facts} fact${t.facts === 1 ? '' : 's'}${t.updated ? ` · ${t.updated}` : ''}`);
  const buttons = topics.slice(0, 30).map(t => [
    { text: `📖 ${t.topic}`, data: `mm:v:${t.topic}` },
    { text: '🗑', data: `mm:d:${t.topic}` },
  ]);
  return { text: `*What I remember*\n${lines.join('\n')}\n\nTap 📖 to read a topic, 🗑 to make me forget it. Or just tell me what to change.`, buttons };
}

/** mm:v:<topic> read · mm:d:<topic> ask · mm:y:<topic> forget · mm:l back to the list. */
export function handleMemoryButton(dataDir: string, data: string): View {
  if (data === 'mm:l') return memoryView(dataDir);
  const m = /^mm:([vdy]):(.+)$/.exec(data);
  const topic = m?.[2] ?? '';
  if (!m || !TOPIC_RE.test(topic)) return { text: 'Unknown action.', buttons: [] };
  const back = [{ text: '⬅️ Back', data: 'mm:l' }];
  const content = readTopic(dataDir, topic);
  if (content === null) return { text: `"${topic}" is already gone.`, buttons: [back] };
  if (m[1] === 'v') {
    const body = content.length > 3500 ? `${content.slice(0, 3500)}\n…` : content;
    return { text: `📖 *${topic}*\n${body}`, buttons: [[{ text: '🗑 Forget this', data: `mm:d:${topic}` }, ...back]] };
  }
  if (m[1] === 'd') {
    return { text: `Forget everything under *${topic}*? This cannot be undone.`, buttons: [[{ text: '🗑 Yes, forget it', data: `mm:y:${topic}` }, { text: 'Keep', data: 'mm:l' }]] };
  }
  const r = rewriteTopic(dataDir, topic, '');
  const list = memoryView(dataDir);
  return { text: `${r.ok ? `🗑 Forgot "${topic}".` : r.message}\n\n${list.text}`, buttons: list.buttons };
}

// --- /activity ------------------------------------------------------------------

// Audit events worth showing the owner, in plain words. Everything else is
// internal; blocked/denied events are counted as one "protected" line.
const LABELS: Record<string, [string, string]> = {
  mail_sent: ['mail sent', 'mails sent'],
  mail_drafted: ['draft written', 'drafts written'],
  mail_moved: ['mail filed away', 'mails filed away'],
  calendar_added: ['calendar entry', 'calendar entries'],
  call_started: ['phone call', 'phone calls'],
  receipt_filed: ['receipt filed', 'receipts filed'],
  drive_uploaded: ['file uploaded', 'files uploaded'],
  web_fetch: ['web page read', 'web pages read'],
  browse_open: ['website opened', 'websites opened'],
  task_added: ['task noted', 'tasks noted'],
  task_done: ['task closed', 'tasks closed'],
  routine_fired: ['mail routine run', 'mail routine runs'],
  memory_updated: ['thing remembered', 'things remembered'],
  watch_pushed: ['mail alert', 'mail alerts'],
  approval_approved: ['request you approved', 'requests you approved'],
  approval_rejected: ['request you declined', 'requests you declined'],
  skill_installed: ['skill installed', 'skills installed'],
  tool_installed: ['integration added', 'integrations added'],
  login_created: ['website account created', 'website accounts created'],
};
const PROTECTED = /(_denied|_refused|_blocked|^injection_detected$|^routine_unauthenticated$|^tool_rate_limited$)/;

/** Local midnight as an ISO string (audit times are UTC). */
function startOfDay(now: Date): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function activityText(now = new Date()): string {
  const events = listAuditEvents({ since: startOfDay(now), limit: 500 });
  const counts = new Map<string, number>();
  let protectedN = 0;
  let errors = 0;
  for (const e of events) {
    if (PROTECTED.test(e.event)) protectedN++;
    else if (/_error$/.test(e.event)) errors++;
    else if (LABELS[e.event]) counts.set(e.event, (counts.get(e.event) ?? 0) + 1);
  }
  const done = [...counts].sort((a, b) => b[1] - a[1]).map(([ev, n]) => `• ${n} ${LABELS[ev]![n === 1 ? 0 : 1]}`);
  const parts = [`*Today*\n${done.length ? done.join('\n') : '• nothing yet'}`];
  if (protectedN) parts.push(`🛡 ${protectedN} risky step${protectedN === 1 ? '' : 's'} blocked — ask me "what was blocked today?" for details.`);
  if (errors) parts.push(`⚠️ ${errors} thing${errors === 1 ? '' : 's'} went wrong — ask me "what failed today?".`);

  const upcoming = getAllSchedules()
    .filter(s => s.status === 'active' && s.nextRun)
    .sort((a, b) => a.nextRun.localeCompare(b.nextRun))
    .slice(0, 8)
    .map(s => {
      const when = new Date(s.nextRun);
      const label = s.systemKey ? s.systemKey.replace(/^system:/, '').replace(/-/g, ' ') : s.task.replace(/^\[[A-Z ]+\]\s*/, '').split('\n')[0]!.slice(0, 60);
      const repeat = s.scheduleType === 'cron' ? ` (${cronToHuman(s.scheduleValue)})` : '';
      return `• ${when.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} — ${label}${repeat}`;
    });
  parts.push(`*Coming up*\n${upcoming.length ? upcoming.join('\n') : '• nothing scheduled'}`);
  return parts.join('\n\n');
}
