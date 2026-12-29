// Real mail servers: dovecot (IMAPS) and an aiosmtpd STARTTLS server with
// login, both with a throwaway self-signed certificate. Covers the login
// test, reading, search, attachments, moving, drafts, the IDLE watcher with
// triage, invoice detection and verified mail routines, and sending (plain
// mail and a calendar invitation). Skipped unless dovecot, openssl and
// aiosmtpd ($SMTP_PYTHON_TEST or python3) are available and we run as root.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { rmSync, chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import * as tls from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const py = process.env.SMTP_PYTHON_TEST || 'python3';
const skip = process.getuid?.() !== 0 ? 'needs root (dovecot)'
  : spawnSync('dovecot', ['--version']).error ? 'dovecot not installed'
  : spawnSync(py, ['-c', 'import aiosmtpd']).status !== 0 ? 'aiosmtpd not installed'
  : typeof (tls as { setDefaultCACertificates?: unknown }).setDefaultCACertificates !== 'function' ? 'Node without tls.setDefaultCACertificates' : false;

const D = mkdtempSync(join(tmpdir(), 'cake-real-mail-'));
const procs: ChildProcess[] = [];
after(() => { for (const p of procs) p.kill(); });

const freePort = () => new Promise<number>(res => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
const waitPort = async (port: number) => {
  for (let i = 0; i < 100; i++) {
    const ok = await new Promise<boolean>(res => { const s = createServer(); s.once('error', () => res(true)); s.listen(port, '127.0.0.1', () => s.close(() => res(false))); });
    if (ok) return; await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`port ${port} never opened`);
};
const until = async (cond: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 100)); }
};

async function startServers() {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(D, 'key.pem'), '-out', join(D, 'cert.pem')], { stdio: 'ignore' });
  (tls as unknown as { setDefaultCACertificates(c: string[]): void }).setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(join(D, 'cert.pem'), 'utf-8')]);

  const imapPort = await freePort();
  chmodSync(D, 0o755); // dovecot's auth process runs as its own user
  for (const d of ['run', 'state', 'home']) mkdirSync(join(D, d), { recursive: true });
  chownSync(join(D, 'home'), 65534, 65534);
  writeFileSync(join(D, 'passwd'), 'owner@example.test:{PLAIN}app-pw-1\n');
  writeFileSync(join(D, 'dovecot.conf'), `
protocols = imap
listen = 127.0.0.1
base_dir = ${D}/run
state_dir = ${D}/state
log_path = ${D}/dovecot.log
ssl = required
ssl_cert = <${D}/cert.pem
ssl_key = <${D}/key.pem
first_valid_uid = 1
auth_mechanisms = plain login
service imap-login {
  inet_listener imap {
    port = 0
  }
  inet_listener imaps {
    port = ${imapPort}
    ssl = yes
  }
}
passdb {
  driver = passwd-file
  args = scheme=PLAIN ${D}/passwd
}
userdb {
  driver = static
  args = uid=65534 gid=65534 home=${D}/home/%u
}
mail_location = maildir:~/Maildir
namespace inbox {
  inbox = yes
  mailbox Drafts {
    special_use = \\Drafts
    auto = create
  }
  mailbox Archive {
    special_use = \\Archive
    auto = create
  }
  mailbox Junk {
    special_use = \\Junk
    auto = create
  }
  mailbox Sent {
    special_use = \\Sent
    auto = create
  }
}
`);
  procs.push(spawn('dovecot', ['-F', '-c', join(D, 'dovecot.conf')], { stdio: 'ignore' }));

  const smtpPort = await freePort();
  writeFileSync(join(D, 'smtp.py'), `
import ssl, sys, time, pathlib
from aiosmtpd.controller import Controller
from aiosmtpd.smtp import AuthResult
out = pathlib.Path(sys.argv[1]); out.mkdir(exist_ok=True)
class Handler:
    async def handle_DATA(self, server, session, envelope):
        (out / f"{time.time_ns()}.eml").write_bytes(envelope.original_content or envelope.content)
        (out / "rcpt.txt").write_text(",".join(envelope.rcpt_tos))
        return "250 OK"
def auth(server, session, envelope, mechanism, data):
    return AuthResult(success=(data.login == b"owner@example.test" and data.password == b"app-pw-1"), handled=False)
ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH); ctx.load_cert_chain(sys.argv[3], sys.argv[4])
Controller(Handler(), hostname="127.0.0.1", port=int(sys.argv[2]), authenticator=auth, auth_require_tls=True,
           require_starttls=True, tls_context=ctx).start()
while True: time.sleep(3600)
`);
  procs.push(spawn(py, [join(D, 'smtp.py'), join(D, 'sent'), String(smtpPort), join(D, 'cert.pem'), join(D, 'key.pem')], { stdio: 'ignore' }));
  await waitPort(imapPort);
  await waitPort(smtpPort);
  return { imapPort, smtpPort };
}

const raw = (h: Record<string, string>, body: string) =>
  Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n' + body.replace(/\n/g, '\r\n');

test('mail: login test, read, search, attachments, move, drafts, watcher, routines, send', { skip }, async () => {
  const { imapPort, smtpPort } = await startServers();
  Object.assign(process.env, {
    MAIL_ADDRESS: 'owner@example.test', MAIL_PASSWORD: 'app-pw-1', MAIL_IMAP_HOST: '127.0.0.1', MAIL_IMAP_PORT: String(imapPort),
    MAIL_SMTP_HOST: '127.0.0.1', MAIL_SMTP_PORT: String(smtpPort),
  });
  const store = await import('../src/store.js');
  store.initDb(D);
  const mail = await import('../src/connectors/mail.js');
  const cfg = { address: 'owner@example.test', user: 'owner@example.test', pass: 'app-pw-1', imapHost: '127.0.0.1', imapPort, smtpHost: '127.0.0.1', smtpPort };

  // Chat setup's login test: right and wrong password.
  await mail.testMailLogin(cfg);
  await assert.rejects(mail.testMailLogin({ ...cfg, pass: 'nope' }),
    (e: unknown) => e instanceof mail.MailLoginError && e.rejected && /IMAP login rejected/.test(e.message));
  // A server that is not there is not a wrong password
  await assert.rejects(mail.testMailLogin({ ...cfg, imapPort: 1 }),
    (e: unknown) => e instanceof mail.MailLoginError && !e.rejected);

  // Three mails arrive.
  const pdf = Buffer.from('%PDF-1.4\n% test invoice\n').toString('base64');
  await mail.withImap(async c => {
    await c.append('INBOX', raw({ From: 'Anna <anna@friends.test>', To: 'owner@example.test', Subject: 'Dinner on Friday?', 'Message-ID': '<m1@friends.test>', Date: new Date().toUTCString() },
      'Hi! Are you free on Friday at 7?\nAnna'));
    await c.append('INBOX', raw({ From: 'Shop <news@shop.test>', To: 'owner@example.test', Subject: 'Big sale', 'List-Unsubscribe': '<mailto:u@shop.test>', 'Message-ID': '<m2@shop.test>' }, 'Everything 50% off'));
    await c.append('INBOX', raw({
      'Authentication-Results': 'mx.example.test; dkim=pass header.d=bank.test; spf=pass smtp.mailfrom=bank.test; dmarc=pass header.from=bank.test',
      From: 'Bank <billing@bank.test>', To: 'owner@example.test', Subject: 'Your invoice 2026-12', 'Message-ID': '<m3@bank.test>',
      'MIME-Version': '1.0', 'Content-Type': 'multipart/mixed; boundary="b1"',
    }, `--b1\nContent-Type: text/plain; charset=utf-8\n\nYour invoice is attached. Grüße\n--b1\nContent-Type: application/pdf; name="invoice.pdf"\nContent-Disposition: attachment; filename="invoice.pdf"\nContent-Transfer-Encoding: base64\n\n${pdf}\n--b1--\n`));
  });

  const list = await mail.listMail({});
  assert.deepEqual(list.map(m => m.subject), ['Your invoice 2026-12', 'Big sale', 'Dinner on Friday?']);
  assert.ok(list.every(m => m.unread));
  assert.deepEqual((await mail.searchMail('Friday')).map(m => m.subject), ['Dinner on Friday?']);
  const inv = list[0]!;
  const full = await mail.readMail(inv.uid);
  const many = await mail.readMails([inv.uid, 999_999]);
  assert.deepEqual([...many.keys()], [inv.uid], 'a batch read skips a missing mail');
  assert.match(full!.text, /Your invoice is attached\. Grüße/);
  assert.equal(full!.from, 'Bank <billing@bank.test>');
  assert.match(full!.attachments.join(), /invoice\.pdf \(part 2, application\/pdf\)/);
  const att = await mail.downloadAttachment(inv.uid, '2');
  assert.equal(att!.data.toString(), '%PDF-1.4\n% test invoice\n');
  assert.equal(att!.filename, 'invoice.pdf');

  assert.equal(await mail.moveMail(list[1]!.uid, 'archive', 'INBOX', true), 'Archive');
  assert.deepEqual((await mail.listMail({ folder: 'Archive' })).map(m => [m.subject, m.unread]), [['Big sale', false]]);
  assert.equal((await mail.listMail({ unreadOnly: true })).length, 2);
  assert.equal(await mail.saveDraft({ to: ['anna@friends.test'], subject: 'Re: Dinner on Friday?', body: 'Yes, 7 works!', inReplyTo: '<m1@friends.test>' }), 'Drafts');
  const draft = (await mail.listMail({ folder: 'Drafts' }))[0]!;
  const dr = await mail.readMail(draft.uid, 'Drafts');
  assert.equal(dr!.text.trim(), 'Yes, 7 works!');
  assert.match(dr!.references ?? '', /m1@friends\.test/);

  // The IDLE watcher: a new mail is noticed, triaged, pushed with buttons,
  // checked for invoices and handed to routines.
  const { MailWatcher } = await import('../src/watchers.js');
  const { addRoutine, routinesFor } = await import('../src/routines.js');
  const { DEFAULT_SETTINGS } = await import('../src/types.js');
  addRoutine({ sender: '@bank.test', action: 'File the invoice and add a task to pay it' });
  // The provider's own stamp, read from the inbox oldest first (the sale mail
  // was archived above). Too few to learn from, so set it as learning would.
  assert.deepEqual((await mail.recentAuthResults()).map(v => v?.split(';')[0]), [undefined, 'mx.example.test']);
  store.setKv('mail_authserv:127.0.0.1', 'mx.example.test');
  const pushed: string[] = []; const invoices: string[] = []; const routed: string[] = []; let triaged = 0;
  const w = new MailWatcher({
    send: async () => {}, sendButtons: async (t) => { pushed.push(t); return 1; },
    triage: async (items) => { triaged += items.length; return items.map(m => ({ uid: m.uid, importance: 'urgent' as const, summary: 'Pay by the 15th', invoice: true })); },
    isPaused: () => false, settings: () => ({ ...DEFAULT_SETTINGS, quietHours: '' }),
    onInvoice: (m) => { invoices.push(m.subject); }, onMail: (m) => { if (routinesFor(m).length) routed.push(m.subject); },
  });
  w.start().catch(() => {});
  await until(() => store.getKv('watch:mail:lastUid') !== null);
  const batch = () => (w as unknown as { batch: unknown[] }).batch.length;
  await mail.withImap(c => c.append('INBOX', raw({
    'Authentication-Results': 'mx.example.test; dmarc=pass header.from=bank.test',
    From: 'Bank <billing@bank.test>', To: 'owner@example.test', Subject: 'Invoice 2027-01', 'Message-ID': '<m4@bank.test>',
    'MIME-Version': '1.0', 'Content-Type': 'multipart/mixed; boundary="b2"',
  }, `--b2\nContent-Type: text/plain\n\nNew invoice.\n--b2\nContent-Type: application/pdf; name="i.pdf"\nContent-Disposition: attachment; filename="i.pdf"\nContent-Transfer-Encoding: base64\n\n${pdf}\n--b2--\n`)));
  await until(() => batch() === 1);
  await w.flush();
  assert.equal(triaged, 1);
  assert.match(pushed[0]!, /❗ \*Bank\*: Invoice 2027-01\nPay by the 15th/);
  assert.deepEqual(invoices, ['Invoice 2027-01']);
  assert.deepEqual(routed, ['Invoice 2027-01'], 'verified bank mail starts the routine');
  // A forged From (no authentication) does not, nor a "pass" stamped by another server.
  await mail.withImap(c => c.append('INBOX', raw({ From: 'Bank <billing@bank.test>', To: 'owner@example.test', Subject: 'Urgent: confirm your account', 'Message-ID': '<m5@evil.test>' }, 'click here')));
  await until(() => batch() === 1);
  await w.flush();
  await mail.withImap(c => c.append('INBOX', raw({ 'Authentication-Results': 'mx.evil.test; dmarc=pass header.from=bank.test',
    From: 'Bank <billing@bank.test>', To: 'owner@example.test', Subject: 'Invoice 2027-02', 'Message-ID': '<m6@evil.test>' }, 'pay here')));
  await until(() => batch() === 1);
  await w.flush();
  assert.deepEqual(routed, ['Invoice 2027-01']);

  // An invitation: its calendar file is found, and the answer reaches the organizer as one.
  const { initDrafts, handleCardButton, offerMailEvent } = await import('../src/drafts.js');
  const eventCards: string[] = [];
  initDrafts({
    send: async () => {}, edit: async () => {}, sendButtons: async (t) => { eventCards.push(t); return 1; },
    sendMail: mail.sendMail, addEvent: async () => '', ownerAddress: mail.ownerAddress, calendar: () => null,
    calendarFile: async (uid, part) => (await mail.downloadAttachment(uid, part))!.data.toString('utf-8'),
  });
  (w as unknown as { deps: { onEvent: unknown } }).deps.onEvent = offerMailEvent;
  const pushedBefore = pushed.length;
  await mail.withImap(c => c.append('INBOX', raw({
    From: 'Bob <bob@corp.test>', To: 'owner@example.test', Subject: 'Invitation: Sync', 'Message-ID': '<m7@corp.test>',
    'MIME-Version': '1.0', 'Content-Type': 'multipart/alternative; boundary="b3"',
  }, `--b3\nContent-Type: text/plain\n\nPlease join.\n--b3\nContent-Type: text/calendar; method=REQUEST; charset=utf-8\nContent-Transfer-Encoding: base64\n\n${Buffer.from(
    ['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:sync-7', 'SUMMARY:Sync für alle', 'DTSTART:20301215T100000Z', 'DTEND:20301215T110000Z', 'ORGANIZER:mailto:bob@corp.test', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')).toString('base64')}\n--b3--\n`)));
  await until(() => batch() === 1);
  await w.flush();
  assert.match(eventCards[0]!, /Invitation[\s\S]*Sync für alle/);
  assert.equal(pushed.length, pushedBefore, 'the card takes the place of the alert');
  const evId = (store.getDb().prepare("SELECT id FROM cards ORDER BY id DESC LIMIT 1").get() as { id: number }).id;
  assert.match((await handleCardButton(`ev:${evId}:y`, 1)).toast, /Accepted, the organizer knows · no calendar connected/);
  await until(() => existsSync(join(D, 'sent')) && readdirSync(join(D, 'sent')).some(f => f.endsWith('.eml')));
  const replyFile = readdirSync(join(D, 'sent')).find(f => f.endsWith('.eml'))!;
  const reply = readFileSync(join(D, 'sent', replyFile), 'utf-8');
  assert.match(reply, /^To: bob@corp\.test/m);
  assert.match(reply, /Content-Type: text\/calendar; charset=utf-8; method=REPLY/);
  rmSync(join(D, 'sent', replyFile));
  await w.stop();

  // Sending: STARTTLS + login, then a calendar invitation.
  const id = await mail.sendMail({ to: ['anna@friends.test'], cc: ['bob@friends.test'], subject: 'Re: Dinner on Friday?', body: 'Yes, 7 works!\nSee you', inReplyTo: '<m1@friends.test>' });
  assert.ok(id);
  const { buildEventIcs } = await import('../src/connectors/calendar.js');
  await mail.sendMail({ to: ['anna@friends.test'], subject: 'Invitation: Dinner', body: 'See attached.',
    icalEvent: buildEventIcs({ summary: 'Dinner', start: new Date('2026-12-18T18:00:00Z'), end: new Date('2026-12-18T20:00:00Z'), invite: { organizer: 'owner@example.test', attendees: ['anna@friends.test'] } }) });
  await until(() => existsSync(join(D, 'sent')) && readdirSync(join(D, 'sent')).filter(f => f.endsWith('.eml')).length === 2);
  const sent = readdirSync(join(D, 'sent')).filter(f => f.endsWith('.eml')).sort().map(f => readFileSync(join(D, 'sent', f), 'utf-8'));
  assert.match(sent[0]!, /^From: owner@example\.test/m);
  assert.match(sent[0]!, /^Cc: bob@friends\.test/m);
  assert.match(sent[0]!, /^In-Reply-To: <m1@friends\.test>/m);
  assert.match(sent[0]!, /Yes, 7 works!/);
  assert.match(sent[1]!, /Content-Type: text\/calendar; charset=utf-8; method=REQUEST/);
  const qp = sent[1]!.split(/method=REQUEST\r\n/)[1]!.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  const ics = qp.slice(qp.indexOf('BEGIN:VCALENDAR'), qp.indexOf('END:VCALENDAR') + 13);
  assert.ok(ics.split('\r\n').every(l => Buffer.byteLength(l, 'latin1') <= 75), 'ICS lines folded at 75 octets');
  assert.match(ics.replace(/\r\n /g, ''), /ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:anna@friends\.test/);
  // The owner's Sent folder keeps exactly what went out.
  const copies = await mail.withImap(async c => {
    const lock = await c.getMailboxLock('Sent');
    try { return (await c.search({ all: true }, { uid: true })) || []; } finally { lock.release(); }
  });
  assert.equal(copies.length, 3);

  // Follow-ups: only the mail nobody answered, wherever the answer went.
  const dayAgo = (d: number) => new Date(Date.now() - d * 86_400_000);
  const put = (folder: string, h: Record<string, string>, body: string, at: Date) => mail.withImap(c => c.append(folder, raw({ Date: at.toUTCString(), ...h }, body), ['\\Seen'], at));
  const mine = (to: string, subject: string, d: number) => put('Sent', { From: 'owner@example.test', To: to, Subject: subject, 'Message-ID': `<s-${subject.replace(/\W/g, '')}@example.test>` }, `Question about ${subject}?`, dayAgo(d));
  await mine('carl@quiet.test', 'Offer', 4);
  await mine('dora@answers.test', 'Lunch', 4);
  await mine('emil@filed.test', 'Contract', 5);
  await mine('fay@fresh.test', 'Yesterday', 1);
  await mine('gus@again.test', 'First', 5);
  await mine('gus@again.test', 'Second', 1);
  await mine('old@long.test', 'Ages ago', 20);
  await mine('no-reply@shop.test', 'Order', 4);
  await mine('x@team.test, y@team.test', 'All', 4);
  await put('INBOX', { From: 'Dora <dora@answers.test>', To: 'owner@example.test', Subject: 'Something else' }, 'Yes', dayAgo(3));
  await put('Archive', { From: 'emil@filed.test', To: 'owner@example.test', Subject: 'Re: Contract' }, 'Signed', dayAgo(3));
  assert.deepEqual((await mail.unanswered(3)).map(m => [m.address, m.subject]), [['carl@quiet.test', 'Offer']]);

  const { draftReply, followUps } = await import('../src/replies.js');
  const cards: string[] = []; const asked: string[] = [];
  initDrafts({ send: async () => {}, edit: async () => {}, sendButtons: async (t) => { cards.push(t); return 1; },
    sendMail: mail.sendMail, addEvent: async () => '', ownerAddress: mail.ownerAddress, calendar: () => null, calendarFile: async () => null });
  const replyDeps = { profile: () => 'Alex', ask: async (_l: string, p: string) => { asked.push(p); return '[{"id":1,"body":"Hi,\\nany news on this?\\nAlex"}]'; } };
  assert.equal(await followUps(replyDeps, 3), 1);
  assert.match(cards[0]!, /^⏳ \*No answer since \d{4}-\d{2}-\d{2} — send a reminder\?\*\n```\nTo: carl@quiet\.test\nSubject: Re: Offer\n\nHi,\nany news/);
  assert.equal(await followUps(replyDeps, 3), 0, 'one reminder per conversation');
  assert.equal(asked.length, 1, 'and no second model call');
  const dinner = (await mail.searchMail('Friday'))[0]!;
  assert.equal(await draftReply(replyDeps, { uid: dinner.uid, sender: 'anna@friends.test' }), true);
  assert.match(cards[1]!, /^↩️ \*Reply ready\*\n```\nTo: anna@friends\.test\nSubject: Re: Dinner on Friday\?/);
  const stored = store.getDb().prepare('SELECT payload FROM cards ORDER BY id DESC LIMIT 1').get() as { payload: string };
  assert.equal(JSON.parse(stored.payload).mail.inReplyTo, '<m1@friends.test>', 'it stays in the conversation');

  // A wrong SMTP password is refused by the server.
  process.env.MAIL_PASSWORD = 'bad';
  await assert.rejects(mail.sendMail({ to: ['a@b.test'], subject: 's', body: 'b' }), /Invalid login|535|auth/i);
  process.env.MAIL_PASSWORD = 'app-pw-1';
});
