// Connecting mail, calendar and contacts from the chat. The password is collected with
// ask_secret (never typed into the normal chat); the owner confirms the exact
// servers on a card before the password is sent anywhere, so an injected
// instruction cannot point it at a lookalike server. A real login test runs
// before anything is saved.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod';
import { configValue, keepNewPassword, newPassword, setConfig, setSecret } from '../secrets.js';
import { requestApproval } from '../approvals.js';
import { logAudit } from '../store.js';
import { testMailLogin, MailLoginError } from './mail.js';
import type { MailConfig } from './mail.js';
import { eventCalendars } from './calendar.js';
import { davLogin, resetDavClient } from './dav.js';
import type { DavKind } from './dav.js';
import type { RunState } from '../types.js';
import { toolText as text } from '../types.js';

interface MailPreset { imap: string; smtp: string; smtpPort: number; note: string; caldav?: string; carddav?: string }

// Hosts and ports from the providers' own help pages (Gmail and Fastmail are
// the long-standing documented values). The login test catches any drift.
const MAIL_PRESETS: Record<string, MailPreset> = {
  'gmail.com': { imap: 'imap.gmail.com', smtp: 'smtp.gmail.com', smtpPort: 465, note: 'Needs an app password: myaccount.google.com/apppasswords (2-step verification must be on).' },
  'icloud.com': { imap: 'imap.mail.me.com', smtp: 'smtp.mail.me.com', smtpPort: 587, note: 'Needs an app-specific password: account.apple.com → Sign-In and Security → App-Specific Passwords.', caldav: 'https://caldav.icloud.com', carddav: 'https://contacts.icloud.com' },
  'gmx.net': { imap: 'imap.gmx.net', smtp: 'mail.gmx.net', smtpPort: 587, note: 'Turn on "POP3/IMAP access" in the GMX settings first.' },
  'web.de': { imap: 'imap.web.de', smtp: 'smtp.web.de', smtpPort: 587, note: 'Turn on "POP3/IMAP access" in the WEB.DE settings first.' },
  'yahoo.com': { imap: 'imap.mail.yahoo.com', smtp: 'smtp.mail.yahoo.com', smtpPort: 465, note: 'Needs an app password: Yahoo account security → Generate app password.' },
  'fastmail.com': { imap: 'imap.fastmail.com', smtp: 'smtp.fastmail.com', smtpPort: 465, note: 'Needs an app password (Settings → Privacy & Security). Not available on the Basic plan.', caldav: 'https://caldav.fastmail.com/', carddav: 'https://carddav.fastmail.com/' },
};
const ALIASES: Record<string, string> = {
  'googlemail.com': 'gmail.com', 'me.com': 'icloud.com', 'mac.com': 'icloud.com',
  'gmx.de': 'gmx.net', 'gmx.at': 'gmx.net', 'gmx.ch': 'gmx.net', 'yahoo.de': 'yahoo.com', 'fastmail.fm': 'fastmail.com',
};
const OAUTH_ONLY = new Set(['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'outlook.de', 'hotmail.de']);

export function mailPreset(address: string): MailPreset | 'oauth' | null {
  const domain = address.split('@')[1]?.toLowerCase() ?? '';
  if (OAUTH_ONLY.has(domain)) return 'oauth';
  return MAIL_PRESETS[ALIASES[domain] ?? domain] ?? null;
}

const HOST_RE = /^(?=.{4,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|\d+\.\d+\.\d+\.\d+)$/i;

/** Mail server names only: no IPs or local names (the password goes there). */
export function validHost(h: string): boolean {
  return HOST_RE.test(h) && !PRIVATE_HOST.test(h);
}

export function validDavUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && validHost(url.hostname) && !url.username && !url.password;
  } catch { return false; }
}

const DAV_ACCOUNTS: Array<{ kind: DavKind; tool: string; what: string; protocol: string; icon: string; google: string; reason: string; next: string }> = [
  {
    kind: 'caldav', tool: 'connect_calendar', what: 'calendar', protocol: 'CalDAV', icon: '📅',
    google: 'Google Calendar needs OAuth: offer its MCP integration.',
    reason: 'I will read your events and add new ones you ask for.', next: 'I will remind the owner of upcoming events.',
  },
  {
    kind: 'carddav', tool: 'connect_contacts', what: 'contacts', protocol: 'CardDAV', icon: '📇',
    google: 'Google contacts need OAuth: offer an MCP integration.',
    reason: 'I will look up people and birthdays. I never change your contacts.', next: 'find_contact looks people up; birthdays appear in calendar_list and the morning brief.',
  },
];

/** Log in once and count the calendars or address books. */
export async function testDav(kind: DavKind, url: string, username: string, password: string): Promise<number> {
  const c = await davLogin(kind, url, username, password);
  return (kind === 'caldav' ? await eventCalendars(c) : await c.fetchAddressBooks()).length;
}

export function connectionTools(state: RunState, onChanged: () => void): Array<SdkMcpToolDefinition<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    tool(
      'connect_mail',
      'Connect the owner\'s mailbox (IMAP/SMTP) from the chat. First call with just the address: it returns the provider\'s settings and what the owner must prepare ' +
      '(usually an app password). Then ask_secret name "mail_password", then call again with confirm=true. Hosts are needed only for providers without a preset ' +
      '(look them up on the provider\'s help page). Outlook/Hotmail need OAuth: offer the Microsoft 365 MCP integration instead (see connect_mail with an Outlook address).',
      {
        address: z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).max(200),
        imap_host: z.string().max(253).optional(),
        smtp_host: z.string().max(253).optional(),
        smtp_port: z.union([z.literal(465), z.literal(587)]).optional(),
        username: z.string().max(200).optional().describe('Only if the login name differs from the address'),
        confirm: z.boolean().optional().describe('true once the password was collected with ask_secret'),
      },
      async (a) => {
        const preset = mailPreset(a.address);
        if (preset === 'oauth') return text('Outlook/Hotmail accounts only allow OAuth sign-in for mail apps, not passwords. Offer the Microsoft 365 integration instead: ' +
          'search_mcp_registry "ms-365" (io.github.Softeria/ms-365-mcp-server), install_tool with npx and the package pinned to the registry\'s version, ' +
          'then call its login tool and give the owner the link and code to sign in on their phone, and verify-login. ' +
          'Tell them it works when they ask in chat (read, search, draft, send with approval); mail watching and draft cards need an IMAP account.');
        const imap = (a.imap_host ?? preset?.imap ?? '').toLowerCase();
        const smtp = (a.smtp_host ?? preset?.smtp ?? '').toLowerCase();
        const smtpPort = a.smtp_port ?? preset?.smtpPort ?? 465;
        if (!imap || !smtp) return text('No preset for this provider: find its IMAP and SMTP server names on its help page and call again with imap_host and smtp_host.');
        if (!validHost(imap) || !validHost(smtp)) return text('Those server names do not look valid.');
        if (!a.confirm) {
          return text(`Settings: IMAP ${imap}:993, SMTP ${smtp}:${smtpPort}. ${preset?.note ?? 'Most providers need an app password for mail apps.'}\n` +
            'Next: ask_secret name "mail_password" with this note as its hint (no separate message), then call connect_mail again with the same settings and confirm=true.');
        }
        const pass = newPassword('MAIL_PASSWORD');
        if (!pass) return text('No password yet: ask_secret name "mail_password" first.');
        const ok = await requestApproval({
          title: `📬 Connect mail ${a.address}`,
          detail: `Servers: ${imap} (IMAP) · ${smtp}:${smtpPort} (SMTP)\nYour password is sent only to these servers.`,
          reason: 'I will read and sort your mail; sending always asks you first.',
        }, state);
        if (ok !== 'approved') return text('Not approved. Nothing saved.');
        const cfg: MailConfig = { address: a.address, user: a.username || a.address, pass, imapHost: imap, imapPort: 993, smtpHost: smtp, smtpPort };
        try {
          await testMailLogin(cfg);
        } catch (err) {
          const hint = err instanceof MailLoginError && !err.rejected
            ? 'The password was not the problem: the server could not be reached or is busy. Check the server names, or try again in a few minutes.'
            : 'Common causes: normal password instead of an app password, IMAP access switched off, wrong user name.';
          return text(`${(err as Error).message.slice(0, 300)}\n${hint} Nothing was saved; the password stays stored for the next try (or ask_secret again).`);
        }
        keepNewPassword('mail_password');
        setConfig('MAIL_ADDRESS', a.address);
        setConfig('MAIL_USERNAME', a.username && a.username !== a.address ? a.username : '');
        setConfig('MAIL_IMAP_HOST', imap);
        setConfig('MAIL_IMAP_PORT', '993');
        setConfig('MAIL_SMTP_HOST', smtp);
        setConfig('MAIL_SMTP_PORT', String(smtpPort));
        logAudit('connect_mail', `${a.address} via ${imap}/${smtp}`);
        onChanged();
        const more = preset?.caldav ? ' This provider also has a calendar and contacts: offer connect_calendar and connect_contacts (same app password, password_from="mail").' : '';
        return text(`Mail connected and tested. I now watch the inbox for important mail.${more}`);
      },
    ),
    ...DAV_ACCOUNTS.map(d => tool(
      d.tool,
      `Connect the owner's ${d.what} (iCloud, Fastmail, Nextcloud, mailbox.org …). For iCloud/Fastmail the URL is known; otherwise find the ${d.protocol} URL on the provider's help page. ` +
      `Password: password_from reuses the one stored for mail or the calendar/contacts, else ask_secret name "${d.kind}_password" first. ${d.google}`,
      {
        url: z.string().max(500).optional(),
        username: z.string().max(200).optional().describe('Defaults to the connected mail address'),
        password_from: z.enum(['mail', 'caldav', 'carddav']).optional().describe('Reuse a stored password (same account)'),
      },
      async (a) => {
        const mailAddress = configValue('MAIL_ADDRESS') ?? undefined;
        const username = a.username ?? mailAddress;
        const preset = mailAddress ? mailPreset(mailAddress) : null;
        const url = a.url ?? (preset && preset !== 'oauth' ? preset[d.kind] : undefined);
        if (!url || !username) return text(`Need the ${d.protocol} URL and the username (usually the email address).`);
        if (!validDavUrl(url)) return text('The URL must be an https address of a public server.');
        const pass = a.password_from ? configValue(`${a.password_from.toUpperCase()}_PASSWORD`) : newPassword(`${d.kind.toUpperCase()}_PASSWORD`);
        if (!pass) return text(a.password_from ? 'No such password stored.' : `No password yet: ask_secret name "${d.kind}_password" first.`);
        const ok = await requestApproval({
          title: `${d.icon} Connect ${d.what} ${username}`,
          detail: `Server: ${new URL(url).hostname}\n${a.password_from ? `The password stored for ${a.password_from === 'mail' ? 'your mail' : a.password_from === 'caldav' ? 'your calendar' : 'your contacts'}` : 'Your password'} is sent to this server.`,
          reason: d.reason,
        }, state);
        if (ok !== 'approved') return text('Not approved. Nothing saved.');
        let count = 0;
        try {
          count = await testDav(d.kind, url, username, pass);
        } catch (err) {
          return text(`Login failed: ${(err as Error).message.slice(0, 300)}. Nothing was saved.`);
        }
        const prefix = d.kind.toUpperCase();
        if (a.password_from) setSecret(`${d.kind}_password`, pass);
        else keepNewPassword(`${d.kind}_password`);
        setConfig(`${prefix}_URL`, url);
        setConfig(`${prefix}_USERNAME`, username);
        resetDavClient(d.kind);
        logAudit(d.tool, `${username} via ${new URL(url).hostname}`);
        onChanged();
        return text(`Connected (${count} found). ${d.next}`);
      },
    )),
  ];
}
