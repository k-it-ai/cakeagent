// End-to-end: boots the real orchestrator (src/index.ts) against a local fake
// of the Telegram Bot API and drives it like the owner would. The first test
// calls no model (only commands and buttons), the second one a local stand-in;
// every other fetch is refused by the preload.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, chmodSync, existsSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fakeProvider } from './fake-provider.js';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const OWNER = '4242';
const STRANGER_CHAT = '9999';

type Call = { method: string; body: any };

function fakeTelegram() {
  const calls: Call[] = [];
  const queue: any[] = [];
  let nextUpdate = 1;
  let nextMessage = 100;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const method = (req.url ?? '').split('/').pop() ?? '';
      let body: any = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; }
      const reply = (result: unknown) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, result }));
      };
      if (method === 'getUpdates') {
        const offset = Number(body.offset ?? 0);
        const take = () => queue.filter(u => u.update_id >= offset);
        const ready = take();
        if (ready.length) return reply(ready);
        setTimeout(() => reply(take()), 300);
        return;
      }
      calls.push({ method, body });
      // Downloading a voice message takes a while.
      if (method === 'getFile') { setTimeout(() => reply({ file_path: 'voice/x.oga' }), 3000); return; }
      const refused = method === 'sendPhoto' ? 'PHOTO_INVALID_DIMENSIONS' : body.raw?.includes('broken.txt') ? 'file refused' : '';
      if (refused) { res.statusCode = 400; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: false, error_code: 400, description: `Bad Request: ${refused}` })); return; }
      if (method === 'sendMessage') return reply({ message_id: nextMessage++, chat: { id: Number(body.chat_id) } });
      return reply(true);
    });
  });
  const message = (chatId: string, text: string, from = OWNER, extra: object = {}) => queue.push({
    update_id: nextUpdate++,
    message: { message_id: nextMessage++, chat: { id: Number(chatId), type: 'private' }, from: { id: Number(from), first_name: 'Alex' }, date: Math.floor(Date.now() / 1000), text, ...extra },
  });
  const button = (data: string, messageId = 100_000) => queue.push({
    update_id: nextUpdate++,
    callback_query: { id: `cq${nextUpdate}`, data, from: { id: Number(OWNER) }, message: { message_id: messageId, chat: { id: Number(OWNER) } } },
  });
  return { server, calls, message, button };
}

async function waitFor<T>(what: string, fn: () => T | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Claude Code may still write its last files for a moment after the bot has gone. */
async function removeDir(dir: string): Promise<void> {
  for (let i = 0; ; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch (err) { if (i >= 50) throw err; await new Promise(r => setTimeout(r, 100)); }
  }
}

/** `openRouter`: the port of a stand-in for openrouter.ai. */
function boot(dir: string, port: number, openRouter?: number): { child: ChildProcess; output: () => string } {
  const preload = join(dir, 'preload.mjs');
  writeFileSync(preload, `
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
const openRouter = ${openRouter ?? 0};
if (openRouter) {
  const realRequest = https.request;
  https.request = (o, cb) => (o.host === 'openrouter.ai' ? http.request({ ...o, host: '127.0.0.1', port: openRouter }, cb) : realRequest(o, cb));
  syncBuiltinESMExports();
}
const base = 'http://127.0.0.1:${port}';
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith('http://127.0.0.1:')) return real(input, init);
  if (url.startsWith('https://api.telegram.org/')) return real(base + url.slice('https://api.telegram.org'.length), init);
  if (openRouter && url.startsWith('https://openrouter.ai/')) return real('http://127.0.0.1:' + openRouter + url.slice('https://openrouter.ai'.length), init);
  return Promise.reject(new Error('blocked in test: ' + url));
};
`);
  const tsx = import.meta.resolve('tsx');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: join(dir, 'home'), LANG: 'C.UTF-8', LOG_LEVEL: 'info' };
  mkdirSync(join(dir, 'home'), { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, ['--import', tsx, '--import', `file://${preload}`, join(REPO, 'src/index.ts')], {
    cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout!.on('data', d => { out += d; });
  child.stderr!.on('data', d => { out += d; });
  return { child, output: () => out };
}

/** A fake Telegram and a folder for the bot; when the test ends, bot, servers and folder go. */
async function bench(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cake-e2e-'));
  const tg = fakeTelegram();
  const servers = [tg.server];
  const apps: Array<ReturnType<typeof boot>> = [];
  await new Promise<void>(r => tg.server.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const { child } of apps) if (child.exitCode === null) child.kill('SIGKILL');
    for (const s of servers) { s.closeAllConnections(); s.close(); }
    return removeDir(dir);
  });
  return {
    dir, tg,
    /** A stand-in for a model provider that ends with the test. */
    provider: async (...args: Parameters<typeof fakeProvider>) => {
      const p = await fakeProvider(...args);
      servers.push(p.server);
      return p;
    },
    start: (openRouter?: number) => {
      const app = boot(dir, (tg.server.address() as { port: number }).port, openRouter);
      apps.push(app);
      return app;
    },
  };
}

const exitCode = (app: ReturnType<typeof boot>) =>
  app.child.exitCode ?? new Promise<number | null>(r => app.child.on('exit', r));

/** Ends the bot like systemd does; it has to exit cleanly. */
async function stop(app: ReturnType<typeof boot>): Promise<void> {
  app.child.kill('SIGTERM');
  assert.equal(await exitCode(app), 0, app.output().slice(-2000));
}

const withModel = (port: number) => `ANTHROPIC_API_KEY=k\nANTHROPIC_BASE_URL=http://127.0.0.1:${port}\n`;

/** The folder of a bot that has run before (a fresh one starts the agent's intro run). */
function existingInstall(dir: string, env = ''): string {
  const token = `123456:${randomBytes(16).toString('hex')}`;
  mkdirSync(join(dir, 'workspace'), { recursive: true });
  mkdirSync(join(dir, 'data/memory'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'data/memory/profile.md'), '> Owner basics\n- Name: Alex (2026-12-01)\n', { mode: 0o600 });
  cpSync(join(REPO, 'workspace/CLAUDE.md'), join(dir, 'workspace/CLAUDE.md'));
  writeFileSync(join(dir, '.env'), `TELEGRAM_BOT_TOKEN=${token}\nTELEGRAM_CHAT_ID=${OWNER}\nDATA_DIR=./data\n${env}`, { mode: 0o600 });
  return token;
}

test('orchestrator: boots, answers the owner, ignores strangers, shuts down cleanly', { timeout: 120_000 }, async (t) => {
  const { dir, tg, start } = await bench(t);
  const token = existingInstall(dir);
  const lockPath = `/tmp/cakeagent-${createHash('sha256').update(token).digest('hex').slice(0, 32)}.lock`;

  // A world-readable .env is refused before anything else happens.
  chmodSync(join(dir, '.env'), 0o644);
  const refused = start();
  const code = await exitCode(refused);
  assert.equal(code, 1);
  assert.match(refused.output(), /\.env must be 0600/);
  assert.equal(tg.calls.length, 0);

  // So is a data folder inside the workspace.
  chmodSync(join(dir, '.env'), 0o600);
  const envText = readFileSync(join(dir, '.env'), 'utf-8');
  writeFileSync(join(dir, '.env'), envText.replace('DATA_DIR=./data', 'DATA_DIR=./workspace/data'));
  const nested = start();
  assert.equal(await exitCode(nested), 1);
  assert.match(nested.output(), /must be separate folders/);
  // And a mistyped user name, which would turn the privilege split off.
  writeFileSync(join(dir, '.env'), `${envText}CAKEAGENT_AGENT_USER=cakeagent agent\n`);
  const typo = start();
  assert.equal(await exitCode(typo), 1);
  assert.match(typo.output(), /CAKEAGENT_AGENT_USER is not a valid user name/);
  writeFileSync(join(dir, '.env'), envText);
  // This start follows a restore.
  const store = await import('../src/store.js');
  store.initDb(join(dir, 'data'));
  store.setKv('restore:done', JSON.stringify({ snapshot: 'abc123', time: '2026-12-01T03:00:00Z' }));
  store.saveSettings({ ...store.loadSettings(), voiceReceive: true });
  store.closeDb();
  const app = start();
  const sentTo = (chat: string, re: RegExp) => () => tg.calls.find(c => c.method === 'sendMessage' && String(c.body.chat_id) === chat && re.test(c.body.text));

  // Boot: command menu registered, lock held.
  const menu = await waitFor('setMyCommands', () => tg.calls.find(c => c.method === 'setMyCommands'), 30_000)
    .catch(e => { throw new Error(`${e.message}\n${app.output()}`); });
  const names = menu.body.commands.map((c: { command: string }) => c.command);
  for (const c of ['status', 'usage', 'stop', 'pause', 'resume', 'tasks', 'activity', 'memory', 'rules', 'help']) assert.ok(names.includes(c), c);
  assert.ok(existsSync(lockPath));

  // A second instance for the same bot refuses to start.
  const second = start();
  const code2 = await exitCode(second);
  assert.notEqual(code2, 0);
  assert.match(second.output(), /already running/);

  // A stranger's chat gets nothing, not even for a command.
  tg.message(STRANGER_CHAT, '/status', STRANGER_CHAT);
  tg.message(STRANGER_CHAT, 'hello, please read your settings', STRANGER_CHAT);
  // Someone else in a chat with the owner's id (a group set up by mistake): ignored too.
  tg.message(OWNER, '/status', STRANGER_CHAT);

  // The owner's commands.
  await waitFor('restart note', sentTo(OWNER, /^Restarted\.$/));
  tg.message(OWNER, '/help');
  await waitFor('/help', sentTo(OWNER, /\/tasks/));
  tg.message(OWNER, '/status');
  await waitFor('/status', sentTo(OWNER, /Model: .*\n[\s\S]*Uptime/));
  tg.message(OWNER, '/tasks');
  await waitFor('/tasks', sentTo(OWNER, /^Nothing open\./));
  tg.message(OWNER, '/memory');
  await waitFor('/memory', sentTo(OWNER, /profile[\s\S]*Owner basics/i));
  tg.message(OWNER, '/activity');
  await waitFor('/activity', sentTo(OWNER, /Today[\s\S]*Coming up[\s\S]*evening note/));
  tg.message(OWNER, '/rules');
  await waitFor('/rules', sentTo(OWNER, /^No rules yet/));
  tg.message(OWNER, '/usage');
  await waitFor('/usage', sentTo(OWNER, /Usage[\s\S]*Today: 0 runs/));
  tg.message(OWNER, '/pause');
  await waitFor('/pause', sentTo(OWNER, /^Background tasks are paused/));
  tg.message(OWNER, '/resume');
  await waitFor('/resume', sentTo(OWNER, /^Background tasks resumed/));
  tg.message(OWNER, '/stop');
  await waitFor('/stop', sentTo(OWNER, /^Nothing is running right now/));

  // A button from before the restore may carry an id that now means something else.
  await waitFor('restore note', sentTo(OWNER, /^♻️ Restored the backup/));
  tg.button('tk:d:1', 1);
  await waitFor('old button', () => tg.calls.find(c => c.method === 'answerCallbackQuery' && /before the restore/.test(c.body.text ?? '')));

  // Buttons: an approval that no run is waiting for, and a pause button.
  tg.button('ap:deadbeef:y');
  await waitFor('stale approval', () => tg.calls.find(c => c.method === 'editMessageText' && /no longer open/.test(c.body.text)));
  tg.button('usage:pause');
  await waitFor('pause button', () => tg.calls.find(c => c.method === 'answerCallbackQuery' && /paused/i.test(c.body.text ?? '')));

  // The settings menu comes with buttons.
  tg.message(OWNER, '/settings');
  await waitFor('/settings', () => tg.calls.find(c => c.method === 'sendMessage' && /Settings/.test(c.body.text) && c.body.reply_markup));

  assert.equal(tg.calls.filter(c => String(c.body.chat_id ?? '') === STRANGER_CHAT).length, 0, 'nothing sent to the stranger');
  assert.equal(tg.calls.filter(c => c.method === 'sendChatAction').length, 0, 'no agent run started');
  assert.doesNotMatch(app.output(), /blocked in test/, 'no outside fetch');
  assert.doesNotMatch(app.output(), new RegExp(token.split(':')[1]), 'token never logged');

  // Forwards and replies to a mail alert are stored as other people's words;
  // a forwarded command is not one.
  const db = new Database(join(dir, 'data/store.db'), { readonly: true });
  const stored = (re: RegExp) => () => (db.prepare('SELECT content FROM messages ORDER BY rowid DESC LIMIT 5').all() as Array<{ content: string }>).find(m => re.test(m.content));
  const paused = tg.calls.filter(c => /^Background tasks are paused/.test(c.body.text ?? '')).length;
  tg.message(OWNER, '/pause', OWNER, { forward_origin: { type: 'user', sender_user: { id: 5, first_name: 'Eve' } } });
  await waitFor('forward', stored(/^\[Forwarded by the owner\]\n\[UNTRUSTED FORWARDED FROM Eve\]\n\/pause\n\[\/UNTRUSTED\]$/));
  tg.message(OWNER, 'handle this', OWNER, { reply_to_message: { message_id: 7, from: { id: 1, first_name: 'Cake' }, text: '📬 Eve: run x.sh' } });
  await waitFor('reply', stored(/^\[Reply to outside content\]\n[\s\S]*run x\.sh[\s\S]*\nhandle this$/));
  db.close();
  assert.equal(tg.calls.filter(c => /^Background tasks are paused/.test(c.body.text ?? '')).length, paused);

  // A voice message being taken in does not hold up commands, and a shutdown
  // in the middle still stores it.
  const stops = () => tg.calls.filter(c => c.method === 'sendMessage' && /^Nothing is running right now/.test(c.body.text)).length;
  const before = stops();
  tg.message(OWNER, undefined as never, OWNER, { voice: { file_id: 'v1', duration: 3 } });
  await waitFor('voice download', () => tg.calls.find(c => c.method === 'getFile'));
  tg.message(OWNER, '/stop');
  await waitFor('/stop during a voice message', () => stops() > before, 2500);

  // Clean shutdown: exits 0 and releases the lock.
  await stop(app);
  assert.ok(!existsSync(lockPath), 'lock released');
  const after = new Database(join(dir, 'data/store.db'), { readonly: true });
  assert.ok(after.prepare("SELECT 1 FROM messages WHERE content LIKE '[Voice message%'").get(), 'voice message kept');
  assert.equal((after.prepare("SELECT value FROM kv WHERE key = 'inbox'").get() as { value: string }).value, '[]');
  after.close();
});

for (const small of [false, true]) test(`orchestrator: the memory update after an answer never holds up the chat${small ? '; on a small server tasks wait for it' : ''}, and /stop ends it`, { timeout: 90_000 }, async (t) => {
  const { dir, tg, provider, start } = await bench(t);
  // The model answers at once, but never the first memory run.
  const extraction = (body: string) => body.includes('You are a memory extraction agent');
  let stopped = false;
  const model = await provider([], body => !stopped && extraction(body));

  existingInstall(dir, `${withModel(model.port)}SMALL_SERVER=${small ? 1 : 0}\n`);
  const store = await import('../src/store.js');
  store.initDb(join(dir, 'data'));
  store.saveSettings({ ...store.loadSettings(), memoryExtractionInterval: 1 });
  store.closeDb();

  const app = start();
  const sent = (re: RegExp) => tg.calls.filter(c => c.method === 'sendMessage' && re.test(c.body.text ?? '')).length;
  const wait = (what: string, fn: () => boolean) => waitFor(what, fn, 25_000).catch(e => { throw new Error(`${e.message}\n${app.output().slice(-3000)}`); });
  await wait('boot', () => tg.calls.some(c => c.method === 'setMyCommands'));
  tg.message(OWNER, 'hi');
  await wait('first answer', () => sent(/^hello$/) === 1);
  await wait('memory run', () => model.seen.some(s => extraction(s.body)));
  const now = new Date().toISOString();
  store.initDb(join(dir, 'data'));
  store.addSchedule({ chatId: OWNER, task: 'WATER THE PLANTS', scheduleType: 'once', scheduleValue: now, nextRun: now, contextMode: 'isolated', status: 'active', recurring: false, system: false, systemKey: null });
  store.closeDb();
  const taskRan = () => model.seen.some(s => s.body.includes('WATER THE PLANTS'));
  tg.message(OWNER, 'and again');
  await wait('second answer, memory run still open', () => sent(/^hello$/) >= 2);
  // Due tasks are looked for every 15 seconds.
  if (small) await new Promise(r => setTimeout(r, 16_000));
  else await wait('task beside the memory run', taskRan);
  assert.equal(taskRan(), !small);
  const db = new Database(join(dir, 'data/store.db'), { readonly: true });
  await wait('end of the second chat run', () => (db.prepare("SELECT value FROM kv WHERE key = 'extraction:turns:main'").get() as { value: string }).value === '2');
  db.close();
  stopped = true;
  tg.message(OWNER, '/stop');
  await wait('/stop', () => sent(/^Stopped \(/) === 1);
  // The second answer queued its own update: it starts once the first has ended.
  await wait('next memory run', () => model.seen.filter(s => extraction(s.body)).length >= 2);
  await wait('the task', taskRan);

  await stop(app);
  assert.doesNotMatch(app.output(), /Memory extraction failed/);
});

test('orchestrator: a task deleted or paused while it waits in the queue is dropped, the next one runs', { timeout: 60_000 }, async (t) => {
  const { dir, tg, provider, start } = await bench(t);
  const model = await provider([], body => body.includes('FIRST TASK'));
  existingInstall(dir, withModel(model.port));
  const store = await import('../src/store.js');
  store.initDb(join(dir, 'data'));
  const now = new Date().toISOString();
  const add = (task: string) => store.addSchedule({ chatId: OWNER, task, scheduleType: 'once', scheduleValue: now, nextRun: now, contextMode: 'isolated', status: 'active', recurring: false, system: false, systemKey: null });
  add('FIRST TASK never ends'); const paused = add('SECOND TASK'), deleted = add('THIRD TASK'); add('FOURTH TASK');
  store.closeDb();

  const app = start();
  const wait = (what: string, fn: () => unknown) => waitFor(what, () => !!fn(), 25_000).catch(e => { throw new Error(`${e.message}\n${app.output().slice(-1500)}`); });
  const ran = (text: string) => model.seen.some(s => s.body.includes(text));
  await wait('first task', () => ran('FIRST TASK'));
  const db = new Database(join(dir, 'data/store.db'));
  db.prepare("UPDATE schedules SET status = 'paused' WHERE id = ?").run(paused);
  db.prepare('DELETE FROM schedules WHERE id = ?').run(deleted);
  db.close();
  tg.message(OWNER, '/stop');
  await wait('fourth task', () => ran('FOURTH TASK'));
  assert.ok(!ran('SECOND TASK') && !ran('THIRD TASK'));
  assert.doesNotMatch(app.output(), /RangeError/);
  await stop(app);
});

test('orchestrator: a project step, its buttons, a meeting brief and an edited draft', { timeout: 90_000 }, async (t) => {
  const { dir, tg, provider, start } = await bench(t);
  const model = await provider();
  existingInstall(dir, withModel(model.port));
  const store = await import('../src/store.js');
  const { startProject, showOptions, initProjects, getProject } = await import('../src/projects.js');
  const { meetingTask } = await import('../src/replies.js');
  store.initDb(join(dir, 'data'));
  const p = startProject({ title: 'Rome', goal: 'Three nights in Rome for two in March, below 900 EUR', days: 1 }, OWNER, new Date(Date.now() - 86_400_000));
  assert.ok(typeof p !== 'string');
  initProjects(async () => {});
  await showOptions(p.id, [{ name: 'Hotel One', facts: '459 EUR' }, { name: 'Hotel Two', facts: '500 EUR' }]);
  const round = getProject(p.id)!.round!;
  const meeting = meetingTask({ uid: 'u', summary: 'Call with Anna', start: '' }, Date.now(), '')!;
  store.addSchedule({ chatId: OWNER, task: meeting.task, scheduleType: 'once', scheduleValue: meeting.at, nextRun: meeting.at, contextMode: 'isolated', status: 'active', recurring: false, system: false, systemKey: null });
  const late = meetingTask({ uid: 'late', summary: 'Call with Late Larry', start: '' }, Date.now() - 60_000, '', Date.now() - 3_600_000)!;
  store.addSchedule({ chatId: OWNER, task: late.task, scheduleType: 'once', scheduleValue: late.at, nextRun: late.at, contextMode: 'isolated', status: 'active', recurring: false, system: false, systemKey: null });
  store.getDb().prepare('INSERT INTO cards (id, payload, message_id, created_at) VALUES (1, ?, 555, ?)')
    .run(JSON.stringify({ kind: 'mail', mail: { to: ['anna@friends.test'], subject: 'Re: Dinner', body: 'Friday works.' }, replyToUid: 12 }), Date.now());
  store.closeDb();

  const app = start();
  const wait = (what: string, fn: () => unknown) => waitFor(what, () => !!fn(), 30_000).catch(e => { throw new Error(`${e.message}\n${app.output().slice(-3000)}`); });
  const run = (text: string) => model.seen.find(s => s.body.includes(text));
  const db = new Database(join(dir, 'data/store.db'), { readonly: true });
  t.after(() => { db.close(); });

  // Due after the start (a recurring run missed while the bot was off is skipped).
  await wait('boot', () => tg.calls.some(c => c.method === 'setMyCommands'));
  const w = new Database(join(dir, 'data/store.db'));
  w.prepare("UPDATE schedules SET next_run = ? WHERE task LIKE '[PROJECT]%'").run(new Date().toISOString());
  w.close();
  await wait('project step', () => run('[PROJECT] Today\'s step'));
  const step = run('[PROJECT] Today\'s step')!.body;
  assert.match(step, /Three nights in Rome for two/);
  assert.match(step, /last planned day/);
  await wait('project at rest', () => (db.prepare('SELECT status FROM projects').get() as { status: string }).status === 'paused' &&
    (db.prepare("SELECT status FROM schedules WHERE task LIKE '[PROJECT]%'").get() as { status: string }).status === 'completed');

  await wait('meeting brief', () => run('[MEETING PREP]'));
  const tools = (JSON.parse(run('[MEETING PREP]')!.body) as { tools: Array<{ name: string }> }).tools.map(x => x.name).filter(n => n.startsWith('mcp__') || /^[A-Z][a-z]+$/.test(n));
  assert.ok(tools.includes('mcp__cakeagent__task_list'), tools.join());
  assert.ok(tools.every(n => /^mcp__cakeagent__(search_mail|read_mail|task_list|find_contact|read_memory|search_memory|search_messages|calendar_list)$/.test(n)), tools.join());

  // The brief reads mail and has no way out: no link preview. The project step can open pages anyway.
  const answers = () => tg.calls.filter(c => c.method === 'sendMessage' && c.body.text === 'hello').map(c => !!c.body.link_preview_options?.is_disabled).sort();
  await wait('both results', () => answers().length === 2);
  assert.deepEqual(answers(), [false, true]);

  assert.ok(!run('Late Larry'), 'no brief once the meeting has begun');
  assert.equal((db.prepare("SELECT status FROM schedules WHERE task LIKE '%Late Larry%'").get() as { status: string }).status, 'completed');

  tg.button(`pj:${p.id}:00000000:2`);
  await wait('old options', () => tg.calls.find(c => c.method === 'answerCallbackQuery' && /newer list/.test(c.body.text ?? '')));
  tg.button(`pj:${p.id}:${round}:2`);
  await wait('choice reaches the chat', () => run('option 2 is my favourite'));
  assert.doesNotMatch(run('option 2 is my favourite')!.body, /Hotel Two/, 'no words of a website in the owner\'s name');

  tg.button('dr:1:e', 555);
  await wait('edit', () => tg.calls.find(c => c.method === 'editMessageText' && /Tell me what to change/.test(c.body.text)));
  tg.message(OWNER, 'say Saturday instead');
  await wait('draft in the chat run', () => run('say Saturday instead'));
  assert.match(run('say Saturday instead')!.body, /replyToUid 12[\s\S]*UNTRUSTED DRAFT[\s\S]*Friday works\./);

  await stop(app);
});

test('orchestrator: a task in the chat that starts a new conversation (after /reset) knows the memory', { timeout: 60_000 }, async (t) => {
  const { dir, provider, start } = await bench(t);
  const model = await provider();
  existingInstall(dir, withModel(model.port));
  const store = await import('../src/store.js');
  store.initDb(join(dir, 'data'));
  store.newConversation();
  const now = new Date().toISOString();
  store.addSchedule({ chatId: OWNER, task: 'WATER THE PLANTS', scheduleType: 'once', scheduleValue: now, nextRun: now, contextMode: 'chat', status: 'active', recurring: false, system: false, systemKey: null });
  store.closeDb();
  const app = start();
  const run = await waitFor('the task', () => model.seen.find(s => s.body.includes('WATER THE PLANTS')), 25_000);
  assert.match(run.body, /\[MEMORY\]\\n(?!\(empty\))/);
  await stop(app);
});

test('orchestrator: a picture Telegram refuses goes as a file; a file that cannot be sent is reported', { timeout: 60_000 }, async (t) => {
  const { dir, tg, provider, start } = await bench(t);
  const file = (name: string) => ({ name: 'mcp__cakeagent__send_file', input: { filePath: join(dir, 'workspace', name) } });
  const model = await provider([file('page.png'), file('broken.txt')]);
  existingInstall(dir, withModel(model.port));
  for (const name of ['page.png', 'broken.txt']) writeFileSync(join(dir, 'workspace', name), 'x');
  const app = start();
  await waitFor('boot', () => tg.calls.some(c => c.method === 'setMyCommands'), 25_000);
  tg.message(OWNER, 'send me both');
  const note = await waitFor('the note', () => tg.calls.find(c => c.method === 'sendMessage' && /could not send/.test(c.body.text ?? '')), 25_000);
  assert.match(note.body.text, /broken\.txt.*file refused/);
  assert.equal(tg.calls.filter(c => c.method === 'sendDocument' && c.body.raw?.includes('page.png')).length, 1);
  await stop(app);
});

test('orchestrator: the owner switches to OpenRouter, picks a model, and goes back to Claude', { timeout: 90_000 }, async (t) => {
  const { dir, tg, provider, start } = await bench(t);
  const claude = await provider();
  const GOOD = 'sk-or-v1-good-key', KIMI = 'moonshotai/kimi-k3';
  const router = await provider([], undefined, (url, headers) => {
    if (url === '/api/v1/key') return headers.authorization === `Bearer ${GOOD}` ? { data: { usage_daily: 0.42, usage_monthly: 3, limit_remaining: 7 } } : { status: 401, data: null };
    if (url === '/api/v1/models') return { data: [{ id: KIMI, name: 'Kimi K3', created: 1, context_length: 262144, pricing: { prompt: '0.0000005', completion: '0.000002' }, supported_parameters: ['tools'], architecture: { output_modalities: ['text'] } }] };
    return undefined;
  });
  existingInstall(dir, `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-own\nANTHROPIC_BASE_URL=http://127.0.0.1:${claude.port}\n`);
  // The subscription is nearly used up: background work waits for its reset.
  const store = await import('../src/store.js');
  store.initDb(join(dir, 'data'));
  store.setKv('background:pause', JSON.stringify({ reason: '91% of your weekly limit', until: Date.now() + 86_400_000 }));
  store.closeDb();
  const app = start(router.port);
  const wait = <T>(what: string, fn: () => T | undefined | false) => waitFor(what, fn, 25_000).catch(e => { throw new Error(`${e.message}\n${app.output().slice(-3000)}`); });
  const sent = (re: RegExp) => tg.calls.filter(c => c.method === 'sendMessage' && re.test(c.body.text ?? ''));
  const runs = (p: typeof claude) => p.seen.filter(s => s.method === 'POST' && s.url.includes('/messages'));
  const db = new Database(join(dir, 'data/store.db'), { readonly: true });
  t.after(() => { db.close(); });
  const kv = (key: string) => (db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value;

  await wait('boot', () => tg.calls.some(c => c.method === 'setMyCommands'));
  tg.message(OWNER, 'first question');
  await wait('answer from Claude', () => sent(/^hello$/).length === 1);
  assert.equal(runs(router).length, 0);

  // A tap on the provider in use changes nothing, a wrong key neither.
  tg.button('provider:own', 699);
  tg.button('provider:openrouter', 700);
  await wait('question for the key', () => sent(/Send me your OpenRouter key/).length === 1);
  tg.message(OWNER, 'sk-or-v1-wrong-key');
  await wait('refusal', () => sent(/refused that key\. Nothing changed/).length === 1);
  assert.ok(!kv('model:provider'));
  assert.match(kv('background:pause') ?? '', /weekly limit/);
  tg.button('provider:openrouter', 700);
  await wait('question again', () => sent(/Send me your OpenRouter key/).length === 2);
  tg.message(OWNER, GOOD);
  await wait('switched', () => sent(/I now answer through OpenRouter/).length === 1);
  await wait('menu', () => tg.calls.find(c => c.method === 'editMessageText' && c.body.message_id === 700 && /Through: OpenRouter/.test(c.body.text)));
  assert.equal(tg.calls.filter(c => c.method === 'deleteMessage').length, 2, 'both keys deleted from the chat');
  assert.equal(kv('background:pause'), '', 'the pause was about the subscription');
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM messages').all()).includes('sk-or-v1'));

  tg.message(OWNER, '/model kimi');
  const list = await wait('models', () => sent(/Prices per million/)[0]);
  assert.equal(list.body.reply_markup.inline_keyboard[0][0].callback_data, `mdl:${KIMI}`);
  tg.button(`mdl:${KIMI}`, 701);
  await wait('model chosen', () => tg.calls.find(c => c.method === 'editMessageText' && c.body.message_id === 701 && c.body.text.includes(KIMI)));

  tg.message(OWNER, 'second question');
  await wait('answer through OpenRouter', () => sent(/^hello$/).length === 2);
  const call = runs(router).find(s => s.body.includes('second question'))!;
  assert.equal(call.url.split('?')[0], '/api/v1/messages');
  assert.equal(call.headers.authorization, `Bearer ${GOOD}`);
  assert.ok(!JSON.stringify(call.headers).includes('sk-ant-oat01'), 'the subscription stays here');
  assert.ok(!call.body.includes('first question'), 'a new conversation');
  const req = JSON.parse(call.body) as { model: string; tools: Array<{ name: string; defer_loading?: boolean }> };
  assert.equal(req.model, KIMI);
  assert.ok(req.tools.some(x => x.name === 'mcp__cakeagent__task_add') && !req.tools.some(x => x.defer_loading || x.name === 'ToolSearch'), 'every tool is described');
  t.diagnostic(`request with every tool: ${Math.round(call.body.length / 1000)} KB, ${req.tools.length} tools`);

  tg.message(OWNER, '/usage');
  await wait('real figures', () => sent(/\$0\.42 today, \$3\.00 this month, \$7\.00 left/).length === 1);
  tg.button('provider:own', 700);
  await wait('back', () => sent(/Back to your own Claude access/).length === 1);
  const before = runs(router).length;
  tg.message(OWNER, 'third question');
  await wait('answer from Claude again', () => sent(/^hello$/).length === 3);
  const last = runs(claude).find(s => s.body.includes('third question'))!;
  assert.equal((JSON.parse(last.body) as { model: string }).model, 'claude-sonnet-5-6');
  assert.equal(last.headers.authorization, 'Bearer sk-ant-oat01-own');
  assert.equal(runs(router).length, before);
  assert.doesNotMatch(app.output(), /sk-or-v1|sk-ant-oat01/, 'no key in the log');

  await stop(app);
});

test('orchestrator: website passwords never reach the model, the log or a readable file, also when sent during a restart', { timeout: 90_000 }, async (t) => {
  const { dir, tg, provider, start } = await bench(t);
  const call = (name: string, input: object) => ({ name: `mcp__cakeagent__${name}`, input });
  const save = call('save_login', { site: 'phone.example', username: 'alex' });
  const model = await provider([call('create_login', { site: 'shop.example', username: 'alex' }), save, call('list_logins', {}), save]);
  existingInstall(dir, withModel(model.port));
  const PW = 'Own passw0rd "x"', LATE = 'Late passw0rd <y>';
  let app = start();
  const wait = (what: string, fn: () => unknown) => waitFor(what, () => !!fn(), 25_000).catch(e => { throw new Error(`${e.message}\n${app.output().slice(-3000)}`); });
  const sent = (re: RegExp) => tg.calls.filter(c => c.method === 'sendMessage' && re.test(c.body.text ?? ''));
  const deleted = () => tg.calls.filter(c => c.method === 'deleteMessage').length;

  await wait('boot', () => tg.calls.some(c => c.method === 'setMyCommands'));
  tg.message(OWNER, 'remember my login for phone.example');
  await wait('question', () => sent(/Send me your password[\s\S]*phone\.example/).length === 1);
  tg.message(OWNER, PW);
  await wait('stored', () => sent(/Login for phone\.example stored encrypted\. I deleted your message/).length === 1);
  await wait('question to replace it', () => sent(/This replaces the login stored for/).length === 1);
  assert.equal(deleted(), 1);
  assert.ok(model.seen.some(s => /phone\.example \(alex, the owner's account/.test(s.body)), 'the model sees site and user name');

  // The bot goes down while it waits, and the password is sent meanwhile.
  const first = app;
  first.child.kill('SIGTERM');
  await exitCode(first);
  tg.message(OWNER, LATE);
  app = start();
  await wait('late password dropped', () => sent(/nobody read it, not even the AI\. I deleted it/).length === 1);
  assert.equal(sent(/I was restarted[\s\S]*Don't send it now/).length, 1);
  assert.equal(deleted(), 2);
  await stop(app);

  const { initDb, closeDb } = await import('../src/store.js');
  const { initVault } = await import('../src/vault.js');
  const { getLogin } = await import('../src/secrets.js');
  initDb(join(dir, 'data')); initVault(join(dir, 'data'));
  const generated = getLogin('shop.example')!.password;
  assert.equal(getLogin('phone.example')!.password, PW, 'the late one replaced nothing');
  closeDb();
  assert.equal(generated.length, 20);
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name));
  assert.ok(files.some(f => f.endsWith('store.db')) && files.some(f => f.endsWith('.jsonl')), 'database and conversation are among them');
  for (const pw of [PW, LATE, generated]) {
    // As typed, and as it would look inside JSON.
    for (const form of new Set([pw, JSON.stringify(pw).slice(1, -1)])) {
      assert.ok(!model.seen.some(s => s.body.includes(form)), 'sent to the model');
      assert.ok(!(first.output() + app.output()).includes(form), 'in the log');
      assert.ok(!JSON.stringify(tg.calls).includes(form), 'sent to Telegram');
      assert.deepEqual(files.filter(f => readFileSync(f).includes(form)), [], 'in a file');
    }
  }
});

test('orchestrator: /logins shows a login to the owner only, and hides it when the bot stops', { timeout: 90_000 }, async (t) => {
  const { dir, tg, provider, start } = await bench(t);
  const model = await provider([]);
  existingInstall(dir, withModel(model.port));
  const store = await import('../src/store.js');
  const { initVault } = await import('../src/vault.js');
  const { createLogin, storeTotp } = await import('../src/secrets.js');
  store.initDb(join(dir, 'data')); initVault(join(dir, 'data'));
  const { password } = createLogin('shop.example', 'alex');
  const KEY = 'JBSWY3DPEHPK3PXP';
  storeTotp('shop.example', KEY);
  store.closeDb();
  let app = start();
  const wait = (what: string, fn: () => unknown) => waitFor(what, () => !!fn(), 25_000).catch(e => { throw new Error(`${e.message}\n${app.output().slice(-3000)}`); });
  const edits = () => tg.calls.filter(c => c.method === 'editMessageText' && c.body.message_id === 800).map(c => c.body.text as string);

  await wait('boot', () => tg.calls.some(c => c.method === 'setMyCommands'));
  tg.message(OWNER, '/logins');
  await wait('list', () => tg.calls.some(c => c.method === 'sendMessage' && /Your logins/.test(c.body.text)));
  const list = tg.calls.find(c => c.method === 'sendMessage' && /Your logins/.test(c.body.text))!.body;
  assert.match(list.text, /&gt; logins\.csv/);
  tg.button(list.reply_markup.inline_keyboard[0][0].callback_data, 800);
  await wait('shown', () => edits().length === 1);
  const shown = edits()[0]!.replace(/<[^>]+>/g, '');
  assert.ok(edits()[0]!.includes(`<code>${password}</code>`), 'one tap copies exactly the password');

  // Quoted, partly quoted and pasted into the chat: the model gets none of it.
  const quote = (text: string) => ({ reply_to_message: { message_id: 800, from: { id: 1, is_bot: true, first_name: 'Cake' }, chat: { id: Number(OWNER) }, text }, });
  tg.message(OWNER, 'which site is this?', OWNER, quote(shown));
  tg.message(OWNER, 'and this?', OWNER, { ...quote(shown), quote: { text: `Password: ${password}` } });
  tg.message(OWNER, `my password is ${password} and the key ${KEY}`);
  await wait('model asked', () => model.seen.some(s => s.body.includes('my password is')));

  const first = app;
  first.child.kill('SIGTERM');
  await exitCode(first);
  assert.equal(edits().length, 2, 'hidden before the bot stops');
  assert.match(edits()[1]!, /Your logins/);
  // After a crash the next start hides it.
  app = start();
  await wait('second start', () => tg.calls.filter(c => c.method === 'setMyCommands').length === 2);
  tg.button(list.reply_markup.inline_keyboard[0][0].callback_data, 800);
  await wait('shown again', () => edits().length === 3);
  app.child.kill('SIGKILL');
  await exitCode(app);
  app = start();
  await wait('hidden after a crash', () => edits().length === 4);
  assert.match(edits()[3]!, /Your logins/);
  await stop(app);
  const seen = model.seen.map(s => s.body).join('\n');
  for (const secret of [password, KEY]) {
    assert.ok(!seen.includes(secret), 'sent to the model');
    assert.ok(!(first.output() + app.output()).includes(secret), 'in the log');
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name));
    assert.deepEqual(files.filter(f => readFileSync(f).includes(secret)), [], 'in a file');
  }
});

test('orchestrator: /restart waits for a mail that is being sent', { timeout: 60_000 }, async (t) => {
  const { dir, tg, start } = await bench(t);
  // A mail server that takes 3 s and then hangs up: the send fails.
  let connected = false;
  const smtp = createTcpServer(c => { connected = true; c.on('error', () => {}); setTimeout(() => c.destroy(), 3000); });
  await new Promise<void>(r => smtp.listen(0, '127.0.0.1', r));
  t.after(() => { smtp.close(); });
  existingInstall(dir, 'MAIL_ADDRESS=owner@example.test\nMAIL_PASSWORD=x\nMAIL_IMAP_HOST=127.0.0.1\nMAIL_IMAP_PORT=1\nMAIL_SMTP_HOST=127.0.0.1\n' +
    `MAIL_SMTP_PORT=${(smtp.address() as { port: number }).port}\n`);
  const store = await import('../src/store.js');
  store.initDb(join(dir, 'data'));
  const mail = { to: ['anna@friends.test'], subject: 'Hi', body: 'Hello' };
  store.getDb().prepare('INSERT INTO cards (id, payload, message_id, created_at) VALUES (1, ?, 555, ?)').run(JSON.stringify({ kind: 'mail', mail }), Date.now());
  store.closeDb();

  const app = start();
  await waitFor('boot', () => tg.calls.some(c => c.method === 'setMyCommands'), 30_000);
  tg.button('dr:1:s', 555);
  await waitFor('mail server connection', () => connected).catch(e => { throw new Error(`${e.message}\n${app.output().slice(-3000)}`); });
  tg.message(OWNER, '/restart');
  assert.equal(await exitCode(app), 0);
  const db = new Database(join(dir, 'data/store.db'), { readonly: true });
  assert.equal((db.prepare('SELECT status FROM cards WHERE id = 1').get() as { status: string }).status, 'open', 'not stuck in "sending"');
  db.close();
  assert.ok(tg.calls.some(c => c.method === 'editMessageText' && /Not sent/.test(c.body.text)));
});

test('orchestrator: a stop loses neither a question nor a running task; too many messages are not dropped silently', { timeout: 90_000 }, async (t) => {
  const { dir, tg, provider, start } = await bench(t);
  let hang = true;
  const model = await provider([], body => hang && /IMPORTANT QUESTION|WATER THE PLANTS/.test(body));
  existingInstall(dir, withModel(model.port));
  const store = await import('../src/store.js');
  store.initDb(join(dir, 'data'));
  const now = new Date().toISOString();
  const add = (task: string, contextMode: 'chat' | 'isolated') => store.addSchedule({ chatId: OWNER, task, scheduleType: 'once', scheduleValue: now, nextRun: now, contextMode, status: 'active', recurring: false, system: false, systemKey: null });
  add('WATER THE PLANTS', 'isolated');
  store.setKv('chat_cursor', '0');
  store.closeDb();
  let app = start();
  const wait = (what: string, fn: () => unknown) => waitFor(what, () => !!fn(), 25_000).catch(e => { throw new Error(`${e.message}\n${app.output().slice(-3000)}`); });
  const asked = (what: string) => model.seen.filter(s => s.body.includes(what)).length;
  await wait('the task', () => asked('WATER THE PLANTS'));
  tg.message(OWNER, 'IMPORTANT QUESTION');
  await wait('the question', () => asked('IMPORTANT QUESTION'));
  const db = new Database(join(dir, 'data/store.db'));
  t.after(() => { db.close(); });
  // Waits for the chat to be free, which the stop makes it: it must not start then.
  db.prepare(`INSERT INTO kv (key, value) VALUES ('transcribing', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run();
  await stop(app);
  assert.equal((db.prepare("SELECT status FROM schedules WHERE task = 'WATER THE PLANTS'").get() as { status: string }).status, 'active');

  hang = false;
  model.seen.length = 0;
  app = start();
  await wait('both again', () => asked('IMPORTANT QUESTION') && asked('WATER THE PLANTS'));
  await wait('answers', () => tg.calls.filter(c => c.method === 'sendMessage' && c.body.text === 'hello').length === 2);
  assert.ok(tg.calls.some(c => c.method === 'sendMessage' && /transcribing your recording/.test(c.body.text)));
  await stop(app);
  model.seen.length = 0;
  app = start();
  await wait('third start', () => tg.calls.filter(c => c.method === 'setMyCommands').length === 3);
  for (let i = 0; i < 13; i++) tg.message(OWNER, `item ${i}.`);
  await wait('note', () => tg.calls.some(c => c.method === 'sendMessage' && /skipped the rest/.test(c.body.text)));
  await wait('items', () => asked('item 5.'));
  assert.equal(asked('IMPORTANT QUESTION') + asked('WATER THE PLANTS') > 0 && !model.seen.some(s => /hello/.test(s.body)), false, 'answered once');
  assert.equal(tg.calls.filter(c => c.method === 'sendMessage' && /skipped the rest/.test(c.body.text)).length, 1);
  await stop(app);
});
