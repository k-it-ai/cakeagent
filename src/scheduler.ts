import * as store from './store.js';
import { parseCronExpression, computeNextCronRun } from './cron.js';
import { MAX_SCHEDULE_INTERVAL_MS } from './types.js';
import type { ScheduledTask } from './types.js';
import { log } from './logger.js';

/** A timestamp in the one form the scheduler compares (ISO, UTC), or null. */
export function isoTimestamp(value: string): string | null {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** When a schedule fires next, or why it cannot. */
export function nextRunOf(type: ScheduledTask['scheduleType'], value: string, now = new Date()): { next: string } | { error: string } {
  if (type === 'cron') {
    const fields = parseCronExpression(value);
    if (!fields) return { error: `Invalid cron expression: "${value}". Use 5-field format: minute hour day-of-month month day-of-week (e.g. "30 9 * * 1-5" for weekdays at 9:30am).` };
    const next = computeNextCronRun(fields, now);
    return next ? { next: next.toISOString() } : { error: `Cron expression "${value}" has no occurrence in the next eight years.` };
  }
  if (type === 'interval') {
    const ms = Number(value);
    if (!Number.isInteger(ms) || ms <= 0 || ms > MAX_SCHEDULE_INTERVAL_MS) return { error: 'An interval must be a positive integer in milliseconds, at most 365 days.' };
    return { next: new Date(now.getTime() + ms).toISOString() };
  }
  const iso = isoTimestamp(value);
  return iso ? { next: iso } : { error: 'A one-time task needs nextRun or scheduleValue as an ISO 8601 timestamp.' };
}

/** After a run of `task` (as it was when the run started): when it runs next. */
export function advanceScheduledTask(task: ScheduledTask, error?: string): void {
  const now = new Date();
  const lastRun = now.toISOString();

  // Postponed or changed while it ran: the new time stands.
  const saved = store.getScheduleById(task.id);
  if (saved && (saved.nextRun !== task.nextRun || saved.scheduleType !== task.scheduleType || saved.scheduleValue !== task.scheduleValue)) {
    store.updateSchedule(task.id, { lastRun, lastError: error ?? null });
    return;
  }

  if (!task.recurring || task.scheduleType === 'once') {
    store.updateSchedule(task.id, { status: 'completed', lastRun, lastError: error ?? null });
    return;
  }

  const r = nextRunOf(task.scheduleType, task.scheduleValue, now);
  if ('error' in r) {
    store.updateSchedule(task.id, { status: 'paused', lastRun, lastError: error ?? r.error });
    log.warn({ context: 'scheduler', taskId: task.id, scheduleValue: task.scheduleValue }, 'Paused task (invalid schedule)');
    return;
  }
  store.updateSchedule(task.id, { nextRun: r.next, lastRun, lastError: error ?? null });
}
