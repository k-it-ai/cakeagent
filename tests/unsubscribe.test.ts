import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb, closeDb } from '../src/store.js';
import { handleUnsubscribe, initUnsubscribe, newslettersView, noteNewsletter, unsubscribeWays } from '../src/unsubscribe.js';
import type { OutgoingMail } from '../src/connectors/mail.js';

let tmp: string;
const sent: OutgoingMail[] = [];
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cakeagent-unsub-'));
  initDb(tmp);
  initUnsubscribe({ sendButtons: async () => {}, sendMail: async (m) => { sent.push(m); } });
});
after(() => { initUnsubscribe(null); closeDb(); rmSync(tmp, { recursive: true, force: true }); });

const ways = (list: string, post?: string) => unsubscribeWays({ 'list-unsubscribe': list, ...(post ? { 'list-unsubscribe-post': post } : {}) });

test('unsubscribe: reads the header, only safe addresses', () => {
  assert.deepEqual(ways('<mailto:leave@x.example?subject=token123>, <https://x.example/u?a=1>', 'List-Unsubscribe=One-Click'),
    { mailto: { to: 'leave@x.example', subject: 'token123' }, link: 'https://x.example/u?a=1', oneClick: 'https://x.example/u?a=1' });
  assert.deepEqual(ways('<https://x.example/u>'), { link: 'https://x.example/u' }, 'one-click only when the sender says so');
  assert.deepEqual(ways('<https://127.0.0.1/u>, <http://x.example/u>, <mailto:a@b.example,c@d.example>', 'List-Unsubscribe=One-Click'), {});
  assert.equal(ways('<mailto:boss@corp.example?subject=I%20quit%20today&body=x>').mailto!.subject, 'unsubscribe', 'no sentence in the owner\'s name');
  assert.deepEqual(ways(''), {});
});

test('unsubscribe: mail, link, and the list', async () => {
  const note = (sender: string, list: string) => noteNewsletter({ from: `${sender.split('@')[0]} <${sender}>`, sender, headers: { 'list-unsubscribe': list } });
  assert.equal(noteNewsletter({ from: 'A', sender: 'a@x.example', headers: {} }), null);
  const byMail = note('news@shop.example', '<mailto:leave@shop.example>')!;
  note('news@shop.example', '<mailto:leave@shop.example>');
  const byLink = note('blog@site.example', '<https://site.example/leave>')!;
  assert.deepEqual(newslettersView().buttons.map(r => r[0]!.text), ['news (2)', 'blog (1)']);
  const r = await handleUnsubscribe(byMail.data);
  assert.match(r.toast, /Unsubscribe mail sent to news/);
  assert.deepEqual(sent, [{ to: ['leave@shop.example'], subject: 'unsubscribe', body: 'unsubscribe' }]);
  assert.match((await handleUnsubscribe(byMail.data)).toast, /Already done/);
  assert.equal(sent.length, 1, 'a double tap sends once');
  const l = await handleUnsubscribe(byLink.data.replace(/a$/, 'l'));
  assert.equal(l.list, true);
  assert.match(l.message!, /https:\/\/site\.example\/leave/);
  assert.equal(newslettersView().buttons.length, 0);
});

test('unsubscribe: one-click first, then the mail', async () => {
  const calls: Array<[string, RequestInit | undefined]> = [];
  let status = 200;
  initUnsubscribe({ sendButtons: async () => {}, sendMail: async (m) => { sent.push(m); },
    fetch: async (url, init) => { calls.push([url, init]); return new Response(null, { status }); } });
  const note = () => noteNewsletter({ from: 'Deals <d@deals.example>', sender: 'd@deals.example',
    headers: { 'list-unsubscribe': '<https://deals.example/u/1>, <mailto:u@deals.example>', 'list-unsubscribe-post': 'List-Unsubscribe=One-Click' } })!.data;
  const n = sent.length;
  assert.match((await handleUnsubscribe(note())).toast, /^Unsubscribed from Deals/);
  assert.equal(calls[0]![0], 'https://deals.example/u/1');
  assert.deepEqual([calls[0]![1]!.method, calls[0]![1]!.body, calls[0]![1]!.redirect], ['POST', 'List-Unsubscribe=One-Click', 'manual']);
  assert.equal(sent.length, n);
  status = 302;
  assert.match((await handleUnsubscribe(note())).toast, /mail sent/, 'a redirect is not a yes');
  assert.equal(sent.length, n + 1);
});
