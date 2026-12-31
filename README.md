<p align="center">
  <img src=".github/banner.jpg" alt="CakeAgent" style="max-width: 600px; width: 100%;">
</p>

# 🍰 CakeAgent

[![Build](https://github.com/k-it-ai/cakeagent/actions/workflows/build.yml/badge.svg)](https://github.com/k-it-ai/cakeagent/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A personal AI agent you can actually read — around 16,700 lines of TypeScript and 8 runtime dependencies.

CakeAgent connects Claude to Telegram and gives it tools, voice, scheduling, file access, web fetch, and code execution. On top of that it works like a secretary:

- **Mail** — tells you what matters, prepares replies and reminders, tracks parcels, unsubscribes newsletters
- **Calendar and contacts** — invitations, bookings and meeting briefs as cards with buttons
- **Tasks and projects** — to-dos, things you wait for, and plans over several days (a trip, a move)
- **Receipts and documents** — files invoices, watches prices, finds subscriptions, writes Word, Excel, PowerPoint and PDF
- **Phone calls, browser, cloud drive, encrypted backup** — each optional
- **Voice** — understands voice messages in English, German and Russian on your own server

Anything that leaves the server in your name asks you first. New capabilities come from two ecosystems: **MCP** (runtime tool servers) and **skills.sh** (knowledge-driven CLI integrations). Ask "add Google Calendar" in chat and it installs itself.

Runs as a single Node.js 22+ process under a dedicated system user. No web UI, no open ports (the model-key relay listens on 127.0.0.1 only). The optional browser runs in a rootless Podman container.

---

## Why this exists

Open-source AI assistants have a bloat problem. The popular ones ship 400K+ lines of code, 50+ dependencies, WebSocket control planes, and custom plugin marketplaces — then get hit with critical RCE vulnerabilities and tens of thousands of exposed instances. Their plugin ecosystems? Some have been found to leak credentials.

CakeAgent does little itself and lets the ecosystem do the rest. The entire codebase is ~16,700 lines. Integrations come from two open ecosystems — MCP (thousands of tool servers) and skills.sh (CLI knowledge packs). No custom plugin format, no marketplace.

| | CakeAgent | Popular alternatives |
|---|---|---|
| **Source code** | ~16,700 LOC | 400K+ LOC, 50+ modules |
| **Dependencies** | 8 | 47+ direct |
| **Open ports** | 0 | WebSocket, HTTP API |
| **Telegram** | ~400 LOC raw `fetch()` | Framework + adapter |
| **Integrations** | MCP + skills.sh | Custom plugin marketplace |
| **Security** | 11 hook groups + hang watchdog + structured logging, ~85 deny patterns, shell commands, approvals and changes audited | Varies — some have critical RCEs |
| **CVEs** | 0 | Multiple critical RCEs |

---

## Install

Linux server with Node.js 22+ required. **Memory:** the bot itself uses about 85 MB, and each answer about 150 MB more while it is being written. The optional browser takes about 300 MB while a simple page is open, more on heavy sites, and nothing when it is closed. **Disk:** about 500 MB, plus about 800 MB for the browser.

| Server | Works? |
|---|---|
| 2 GB or more | Yes, everything |
| 1 GB, 1 core | Should, without the browser (measured, not yet run on such a server for weeks). Below 1.8 GB the bot does background jobs one at a time and waits with them while it talks to you; the installer offers 2 GB of swap. Anthropic itself recommends more memory for Claude Code |

**Quick install:**

```bash
curl -fsSL https://raw.githubusercontent.com/k-it-ai/cakeagent/main/install.sh | sudo bash
```

**Or manually:**

```bash
git clone https://github.com/k-it-ai/cakeagent.git
cd cakeagent
sudo bash setup.sh
```

The setup script creates a `cakeagent` system user (and a weaker one for the agent's shell), installs everything to `/opt/cakeagent`, asks for your Telegram bot token and Claude credentials, offers the optional features, and starts the service. The agent then says hello first: it picks a name, draws its own avatar, and asks a few questions about you.

The setup script:

1. Checks Node.js
2. Creates a `cakeagent` system user (nologin shell, home at `/opt/cakeagent`)
3. Installs dependencies and builds
4. Configures passwordless sudo for the root helper only (`setup.sh` with `apt-get`, `apt`, `systemctl`, `nft`, `iptables`, `ip6tables`, `ufw`, `firewall-cmd`, `fail2ban-client`, `netfilter-persistent`, `install-config`, `certbot` and a few more, which check their arguments); the bot runs it only after you approve
5. Asks for your **Telegram bot token** — [get one from @BotFather](https://t.me/BotFather)
6. Asks for your **Telegram user ID** — [get it from @userinfobot](https://t.me/userinfobot)
7. Asks for **Claude authentication** (see below; OpenRouter can also be added later in the chat)
8. Offers the optional features — each is a yes/no question you can skip, and each can also be set up later in the chat (mail and calendar are connected there: "connect my mail"):
   - **Cloud drive and encrypted backup** — installs rclone and restic; the agent connects the drive with you in the chat
   - **Phone calls** — Vapi, set up in the chat
   - **Browser** — isolated, slim Chromium in Podman (~800 MB of disk)
9. Installs and starts the systemd service, with the agent's shell as a separate, weaker user (privilege split)

### After the install: everything in the chat

You do not need SSH again. Tell the agent what you want and it walks you through it, one step at a time:

| Say | What happens |
|-----|--------------|
| "Connect my mail" | It fills in the server settings for common providers, asks for the app password with a secure prompt (your message is deleted at once), tests the login and shows you a card to confirm. Calendar and contacts work the same way. |
| "Connect my Google Drive" (or Dropbox, OneDrive, iCloud Drive/Photos, Nextcloud) | It sends you the sign-in link. After you sign in, the browser lands on a page that does not load — copy that address and send it back. iCloud asks for your regular Apple ID password (app-specific passwords do not work) and the code Apple sends; turn on *Access iCloud Data on the Web* first (iPhone: Settings → Apple Account → iCloud). Apple makes rclone sign in again every 30 days; the agent reminds you a few days before. iCloud Photos is read-only, so receipts and backups need one of the other drives (one drive at a time). |
| "Turn on the backup" | Needs the drive. You make up a backup password in your password manager and send it once; the first backup starts right away. |
| "Restore the backup" | Lists the snapshots; you pick one and confirm with a button. |
| `/settings` → OpenRouter, `/model` | Switches between your Claude subscription and any OpenRouter model, and back (see below). |
| "Set up the browser" / "Set up voice" | Runs the installer step as root on the server after you tap ✅. |
| `/update` | Installs the newest release, including installer changes. |

Admin steps that need root run as short-lived systemd jobs (`cakeagent-job@<name>`) from a fixed list — `update`, `browser`, `privsep`, `cloudtools`, `voice`. The agent can only ask for one; you confirm each with a button (turning voice on in `/settings` is that tap), and the result appears in the chat, also after a restart.

### Claude authentication

| Method | Where to get it | Saved as |
|--------|-----------------|----------|
| **Subscription token** (recommended) | Install [Claude Code CLI](https://www.npmjs.com/package/@anthropic-ai/claude-code), run `claude setup-token`, copy the `sk-ant-oat...` token (valid 1 year) | `CLAUDE_CODE_OAUTH_TOKEN` in `.env` |
| **API key** | [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys), copy the `sk-ant-api...` key | `ANTHROPIC_API_KEY` in `.env` |
| **OpenRouter** | [openrouter.ai/keys](https://openrouter.ai/keys), copy the `sk-or-...` key | `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL` in `.env`; added later in the chat: the encrypted vault |

#### Switching between Claude and OpenRouter

The Claude subscription stays the default. You can add OpenRouter in the chat, without SSH:

1. Send `/settings` and tap **OpenRouter**.
2. Create a key at [openrouter.ai/keys](https://openrouter.ai/keys) (you can give it a spending limit) and send it. The bot deletes your message, checks the key and stores it encrypted.
3. Choose the model with `/model`:

| Send | What happens |
|---|---|
| `/model` | Shows which model answers now, and through which provider |
| `/model haiku`, `sonnet` or `opus` | Claude, on either provider (also as buttons in `/settings`) |
| `/model gemini` (any word, also `free`) | Lists matching OpenRouter models with prices, newest first; tap one |
| `/model vendor/name` | Takes exactly that OpenRouter model |

To go back, tap **Claude subscription** in `/settings`. Each side remembers its model. A switch starts a new conversation; memory, tasks and settings stay.

- **Only you switch.** The bot never changes to OpenRouter by itself, not even when the subscription's limit is reached: every message and background task costs money there. `/usage` then also shows what OpenRouter itself counted for your key.
- **Other models may be clumsier.** CakeAgent and Claude Code are made for Claude. The list only offers models that can use tools and hold 200,000 tokens, but how well one works is up to the model. They also read more per message (about 30,000 tokens), because only Claude can look up tools when needed. Tested with one free model: shell command, task with a date, follow-up question.
- **Small jobs** (sorting mail, scanning receipts) stay with Claude Haiku and Sonnet through OpenRouter. With a `:free` model they use that model too, so nothing costs money.
- **Free models** have a daily limit, are often busy, and whoever runs them may keep what you send, your mail included ([privacy settings](https://openrouter.ai/settings/privacy)).
- **Web search** works through OpenRouter with Claude models (tested December 2026, billed by OpenRouter). With other models it is not tested; opening pages (`web_fetch`, the browser) does not depend on the model.

`/usage` shows what you have used. With a subscription it shows the limit windows Claude reports; with a key, spend per day. At 80% you get a warning, at 90% background tasks pause (chat keeps working). Both thresholds and an optional daily budget are in `settings.json`.

### Uninstall

```bash
sudo bash /usr/local/lib/cakeagent/setup.sh uninstall
```

Removes the service and root jobs, the `cakeagent` users, the sudoers entry, the vault key, the update mirror, `/opt/cakeagent-docs`, `/opt/cakeagent-speech`, the swap file it added and `/opt/cakeagent` entirely (data included; restore from a backup if you reinstall). System packages stay.

---

## Architecture

```
 Telegram ◀──▶ Orchestrator (one Node.js process, user cakeagent) ◀──▶ mail, calendar, contacts, drive
                │  polling, commands, buttons, cards, scheduler, two lanes
                ├─ SQLite: messages, tasks, schedules, cards, audit log; encrypted vault
                ├─ data/memory: topic files     data/receipts: archive
                │
                │  one process per answer or task
                ├──▶ Claude Code (user cakeagent-agent): model, shell, files in workspace/
                │      ├─ security hooks check every tool call
                │      ├─ ~80 built-in tools ─────▶ run inside the orchestrator
                │      ├─ external MCP servers ───▶ through a relay in the orchestrator:
                │      │                             hosted ones by https, local ones as cakeagent-mcp
                │      └─ model requests ─────────▶ key relay (127.0.0.1) ──▶ Anthropic or OpenRouter
                │
                ├──▶ speech recognition (TinyASR, a process per voice message)
                ├──▶ browser (rootless Podman, own filter for outgoing traffic)
                └──▶ root helper setup.sh: admin commands and five fixed jobs, only after your ✅
```

The three users are the privilege split: the agent's shell can read neither your keys nor the bot's data, and installed tool servers can read neither. The passwords and the real model key stay in the orchestrator.

| Part | Files |
|---|---|
| Orchestrator, Telegram | `src/index.ts`, `channels/telegram.ts`, `src/scheduler.ts`, `src/cron.ts` |
| Agent runs | `src/agent.ts`, `src/provider.ts`, `src/settings.ts` (provider and model choice), `src/keyrelay.ts`, `src/privsep.ts`, `src/usage.ts` |
| Rules and approvals | `src/hooks.ts`, `src/policy.ts`, `src/approvals.ts`, `src/rules.ts`, `src/security.ts` |
| Tools | `src/tools.ts` (core), `src/connectors/` (mail, calendar, contacts, drive), one file per feature |
| Integrations | `src/mcpproxy.ts`, `src/mcpauth.ts` |
| Storage | `src/store.ts`, `src/vault.ts`, `src/secrets.ts`, `src/memory.ts` |
| Root side | `setup.sh`, `src/jobs.ts` |

`CLAUDE.md` describes every file and the security decisions behind it.

Messages go through three layers. Most never reach a model:

1. **Buttons** (settings, cards, task list) — handled directly in the orchestrator
2. **Commands** (`/status`, `/settings`, `/update`, etc.) — handled in the orchestrator, at once, also while a task runs
3. **Everything else** — sent to the model as a prompt with conversation context and persistent memory

Two lanes run side by side: **chat** (your messages) and **background** (scheduled tasks, mail triage, memory upkeep). A long background job never blocks a reply. On a server with little memory background jobs wait until nothing else runs. `/stop` ends whatever is running now; `/pause` holds all background work until `/resume`.

---

## Features

### First run

After install the agent writes first. It picks a name, draws three SVG avatar drafts (rendered locally with `rsvg-convert`) and you tap the one you like — it becomes the bot's profile photo, together with a short bot description. Then it asks your name, language and city. You can rename or redraw it any time ("call yourself Juno", "make your avatar blue").

### Streaming

Responses are streamed as the agent works. Intermediate text (thinking, progress) appears immediately in Telegram instead of waiting for the full response. When something takes longer than ~25 seconds, a ⏹ Stop button appears.

### Memory and autonomous behavior

Memory is a small index plus topic files (`data/memory/<topic>.md`, e.g. `profile`, `work`, `health`). Every conversation starts with the index — one summary line per topic, sent again when it changes — and the agent reads a topic in full only when it needs it. This keeps prompts short as memory grows. When you say "remember that..." it writes to the right topic. Memory survives restarts and `/reset`. `/memory` shows every topic with 📖 read and 🗑 forget buttons; the agent can search all topics at once.

Three system tasks run automatically (turn the first two off in `/settings`; tell the agent to change a time):

| Task | Default schedule | What it does |
|------|-----------------|-------------|
| **Morning check-in** | 8:57am daily | Today's appointments with one line of prep per meeting (from your latest mail with those people), due tasks, quiet follow-ups, mail that needs you — and, if there is something good, 1–3 ideas with ➕ buttons |
| **Evening note** | 8:47pm daily | A short, humble wrap-up: what happened, what is coming tomorrow. On quiet days just a short good night |
| **Dream** | 3:23am daily | Tidies memory topics — removes outdated entries, merges duplicates, fixes contradictions |

Scheduling uses standard 5-field cron expressions (`minute hour day month weekday`). Missed tasks are recovered on restart — one-shot tasks fire, recurring tasks silently advance.

### Tasks and follow-ups

One list for open loops — things to do, things you are **waiting for** (a reply, an offer, a refund) and things you **promised** someone. The agent adds them when you say so or when a chat or mail clearly creates one ("I'll send it by Friday"). `/tasks` shows the list with ✓ done and 💤 snooze buttons; the morning brief brings up what is due and what has gone quiet.

Mail you sent that asked for an answer and got none for three days brings a **finished reminder** as a draft card, once per conversation (`followUpDays` in the settings, 0 = off).

### Mail, calendar and files

With mail set up, the agent watches your inbox (IMAP IDLE — push, not polling) and decides what deserves a ping:

1. **Your rules** — "always tell me about mail from my landlord", "never about LinkedIn"
2. **Cheap signals** — newsletters and bulk senders are dropped without asking a model
3. **A fast model** sorts the rest into urgent / important / normal / low. It has no tools, so a hostile email can at most change a label

Urgent mail arrives right away, important mail as a silent message, the rest goes into the morning digest. Quiet hours (default 22–7) hold everything but urgent mail. Each alert has 👍 / 👎 / "always" buttons; the agent learns from them.

Some mails get more than an alert (these cards come without a sound, also in quiet hours):

- **Reply ready** — when a person waits for your answer, a finished reply follows the alert as a draft card: 📤 Send, or tell the agent what to change (`replyDrafts`).
- **Before a meeting** — half an hour before an appointment with other people: who they are, what was last said, what is open (`meetingPrep`). No message when there is nothing to say.
- **Invitations** — a card with the time, clashes with your calendar and ✅ Accept / ❔ Maybe / ❌ Decline. The organizer gets a real answer and the event goes into your calendar. Changes and cancellations are handled too.
- **Bookings** — flights, trains, hotels, tables and appointments come as a card; one tap adds them to your calendar.
- **Parcels** — tracked on your task list from "shipped" to "delivered", also when shop and carrier both write. Today's parcels and those to pick up are in the morning brief.
- **Newsletters** — "show my newsletters" lists them by how often they write; a tap unsubscribes (one-click where the sender offers it, else a short mail, else the link for you).

It can search and read mail, save attachments, draft replies and send from your own address. **Every mail comes to you as a draft card first** — 📤 Send / ✏️ Edit / 🗑 Discard. Your tap sends it exactly as shown; Edit means you tell the agent what to change and get a new card. Calendar (CalDAV) gives it your events and lets it add new ones. "Set up a call with Anna next week" gives you an **invite card** with three free times from your calendar; a tap sends a real calendar invitation (.ics) and adds the event to your calendar. Contacts (CardDAV, read-only) let it find addresses and numbers by name and bring up birthdays. Cloud files go through rclone; uploads ask first.

**Mail routines** — standing instructions such as "when the bank sends a statement, file it" or "when Anna writes, put her requests on my list". You confirm each routine on a card. A routine only runs for mail whose sender your mail provider verified (DMARC/DKIM), at most 10 times a day, and anything outgoing still asks you.

Connect them in the chat ("connect my mail"). Built-in settings: Gmail, iCloud, GMX, WEB.DE, Yahoo and Fastmail; any other provider works with its server names. Outlook.com, Hotmail and Microsoft 365 accept no passwords for mail apps: the agent adds the community Microsoft 365 integration (MCP) instead, and you sign in with a code on your phone. It works when you ask in chat; mail watching and draft cards need an IMAP account. The login is tested before anything is saved; settings go to the database, passwords to the encrypted vault. Settings in `.env` still work and take precedence.

### Receipts and documents

Send a photo or PDF of a receipt, invoice or letter. It is filed as `data/receipts/2026/03/2026-03-14_ikea_89.90EUR.pdf`, checked for duplicates, copied to your cloud folder (`Receipts/` by default), and you get one line back: `🧾 IKEA — 89.90 EUR · shopping · 14 Mar 2026`. "What did I spend on food in March?" and "export last quarter as CSV" work out of the box.

How it reads them, cheapest first:
1. **Digital PDFs** (most mailed invoices): the exact text layer is pulled out with `pdftotext` — no OCR, no guessing digits.
2. **Photos and scans**: Claude reads the image directly. A separate OCR step would not help — the model already reads text in images, and OCR tends to lose the layout that tells a total from a subtotal.
3. A fast model extracts the fields. If a field is missing or it is unsure, the strong model gets one more try. Only what is still unreadable is asked of you — nothing is guessed.

Invoices arriving **by mail** with a PDF or image attached are spotted and filed the same way. The first time, you choose *Always / Just this one / No*; to change it later, tell the agent ("stop filing invoices by itself").

Each filed receipt or invoice comes as a card: 📅 remind me the day before it is due, 💶 paid, ✅ put it on my task list, 🛡 warranty (2 years by default; a reminder 30 days before it ends), ↩️ undo.

**Subscriptions and prices.** "What am I paying for every month?" finds recurring charges in the archive (and in your mail), with the yearly total and an offer to cancel what you don't use. "Tell me when this gets cheaper" checks the product page once a day and only writes when the price drops (or hits your target).

Tip: Telegram compresses photos. For small print, send the picture as a *file* (📎 → File).

### Documents

Word, Excel, PowerPoint and PDF files — letters, budgets, slides, itineraries — and **filling in PDF forms** (it lists the fields, asks for what's missing, never signs for you). The installer adds python-docx, openpyxl, pypdf and reportlab from your distribution and python-pptx (hash-pinned) in a root-owned folder, `/opt/cakeagent-docs`. Main chat only.

### Projects over several days

"Plan Rome in March, two people, below 900 €": the agent asks for what is missing, shows two or three options with 👍 buttons, remembers what you liked, and takes one step a day by itself. It writes only when a price fell, something better turned up or a deadline is near, and stops after two weeks unless you say "carry on". You pay on the provider's own page.

Which travel sites answer a server (tested December 2026):

| | Source | Notes |
|---|---|---|
| ✅ Flights | Kiwi.com (its own agent interface) | With a markup: 2–11 € per ticket in three samples |
| ✅ Ryanair | Ryanair's public fare finder | The airline's own price, to compare with Kiwi; not a documented interface, so it may stop working |
| ✅ Hotels | trivago (its own agent interface) | Includes prices of Booking.com, Agoda and the hotels |
| ✅ Airbnb | Browser | |
| 🔑 Russian routes | Aviasales through [Travelpayouts](https://www.travelpayouts.com) | Free token; prices other travellers saw in the last days. Not tested with a real token |
| 🔑 Google Flights and Hotels | [SerpApi](https://serpapi.com) | Say "connect SerpApi"; the agent asks for the key. Not tested with a real key |
| ❌ | travel.ozon.ru, Booking.com, Skyscanner, Google Flights directly | Refuse servers or show a robot check: you get the link |

### Research, bookings and trips

Flights, trains, hotels, restaurants, "the best X near me": a short comparison with prices, the catch and a recommendation. It books what needs no payment (a table, an appointment) through the website — or by phone, if calls are set up — after you confirm the exact details. Anything with payment stops before paying and hands you the link. Trips end up as calendar entries, tasks for deadlines (check-in, cancellation) and price watches.

### Phone calls

With [Vapi](https://vapi.ai) set up, the agent can call a business for you — book an appointment, ask opening hours, reschedule. You approve each call (number, goal, and what it may share). The voice agent says up front that it is an AI assistant calling on your behalf, never pays or agrees to contracts, and hangs up after the time limit (10 min by default). When the call ends you get the summary and transcript.

It gets through phone menus ("press 1 for appointments"), waits on hold, and on voicemail leaves only a short note that you will get back to them. Each call runs in one language (the callee's, which the agent picks; default yours).

Pipeline: Deepgram Nova-3 (speech-to-text, many languages) → Claude Haiku (conversation) → voice (Azure's native German voices for German calls, which also speak English; Vapi voices otherwise).

**Setup happens in the chat.** Answer "yes" to phone calls in the installer and the agent walks you through it:
1. A Vapi account — free to start, no card needed. The agent can sign you up with the browser (it creates a strong password and keeps it in the vault), or you do it yourself.
2. The Vapi API key — the agent copies it from the dashboard (you approve), or you send it once (see *Keys and passwords*).
3. A number that can call out. Vapi's free numbers are US-only and **cannot call out**, so you bring one:
   - **Zadarma** (recommended in Germany): a local number for private persons, about $3/month; calls to German mobiles about $0.02–0.04/min. Needs your ID and a Meldebescheinigung for that city. Or
   - **Twilio** — for businesses or other countries; its German local and mobile numbers are business-only.
4. A 60-second test call to your own phone.

There is no free option for outgoing calls: every provider that connects to the phone network charges per minute. App-only services such as sipgate *satellite* don't hand out SIP credentials, so they cannot be connected.

### Browser

For sites without an API, the agent drives a real Chromium ([agent-browser](https://github.com/vercel-labs/agent-browser)) in its headless-shell build: the same engine without the window parts, which saves about 40% of the memory. It opens pages, clicks, types and takes screenshots. **PDFs** it downloads, also from behind a sign-in ("get my November bill from my phone company"): only in your chat, only real PDFs up to 20 MB, and their text counts as untrusted. To sign in to an account you already have, it asks for the password each time without storing it, or keeps it encrypted if you want ("remember my login for my phone company"): then one tap on a card per sign-in is enough. It runs inside a rootless Podman container: read-only root, no capabilities, destroyed after 10 idle minutes. All its traffic goes through a filter inside the container that only lets public internet addresses through — your home network, the server itself (loopback and its own public address) and cloud metadata addresses are blocked. The image is rebuilt weekly (03–06h) with fresh security updates. Page text is marked as untrusted. It refuses to type card numbers. **Hand-off:** on a CAPTCHA, an SMS/2FA code or "confirm in your app", you get a screenshot with the real website name; your answer is typed into the page, deleted from the chat and never shown to the AI. Ask the agent to set it up (a root job you confirm), or run `sudo bash /usr/local/lib/cakeagent/setup.sh browser`.

### Keys and passwords

**In short:** the AI never sees the passwords. Telegram could, for a moment. On your server they are encrypted. `/logins` shows you what is stored.

**When the bot needs a password or key**, it says "Send me … as the next message". The bot's program, not the AI, takes that one message out of the chat: it encrypts it, stores it, and has Telegram delete it. The AI is only told "stored". So send passwords **only after that question**, never in a normal message, because the AI reads those. `/cancel` stops.

If you are too late (10 minutes) or the bot restarts while it waits, it tells you not to send it any more, and deletes unread what was already on its way.

**When the bot signs in somewhere**, the AI only says "type the login for phone.example into this field". The program opens the vault, checks that the page really belongs to that website (https, a password field, not a frame from another site), and types it. If the page shows the password back, it is blacked out before the AI reads the page. New keys a website shows (an API key, a 2FA setup key, recovery codes) are cut out as well: the AI reads "[hidden key 3]" and can only say "store number 3". They are recognised by their shape, so a very short or unusual one could slip through.

**Who can see a password you send?**

| Who | Can they see it? |
|---|---|
| The AI (Anthropic or OpenRouter) | **No.** It gets the name of the website and your user name, never the password |
| Telegram | **Yes, in principle, for a moment.** Chats with bots are encrypted on the way and [on Telegram's servers](https://telegram.org/faq#q-so-how-do-you-encrypt-data), but Telegram holds the keys: end-to-end encrypted "secret chats" do not exist for bots. The bot deletes the message within seconds and says so if that failed. What Telegram keeps internally nobody outside can check |
| Someone with your unlocked phone or your Telegram account | Not a password you sent: it is deleted, and the bot never shows it. **But they can open `/logins`** and see the accounts the bot created, and use your bot. Turn on Telegram's two-step verification and a passcode for the app |
| Your server | Encrypted in the database (AES-256-GCM); the key is kept apart from it. Whoever has root on the server, its provider included, could get at it, as with any program that signs in by itself |
| Your backup | Included, encrypted with your backup password |
| The website | Yes, that is what the password is for |

**Is that safe enough?** For a shop, a phone company or an API key with a spending limit: we think so. For your bank, your main mail account or your Apple/Google account: don't store the password here. The bot can ask for it each time (it still passes through Telegram), or you sign in there yourself.

**Without Telegram:** a key can also be typed on the server. (Website passwords cannot yet.)

```bash
sudo bash /usr/local/lib/cakeagent/setup.sh secret vapi_api_key
```

**Accounts the bot creates for you** (only when you ask) get a random password: 20 characters from the system's cryptographic random source, about 120 bits, a different one for every website. `/logins` shows it to you.

**Accounts you already have:** say "remember my login for *site*". You see the exact website and user name before you send the password, and from then on every sign-in needs your tap on a card that names the website and page. Changed your password? Say it again, the old one is replaced. "Forget my login for *site*" deletes it. Captchas and phone or ID checks come to you.

**`/logins`: look them up.** A list of your websites; tap one and the message shows website, user name, password and, if there is one, the 2FA code and setup key for one minute. A tap on a value copies it. The bot's program does this, not the AI, and the message changes in place, so nothing pops up as a notification. For your own accounts you see only the website and user name. Each time, the password passes through Telegram once more.

**Two-factor codes (2FA)** for accounts the bot created: say "turn on 2FA for *site*". You confirm on a card, the bot keeps the setup key encrypted and makes the 6-digit codes itself. To have the codes in Apple's Passwords app too, copy the setup key from `/logins` and paste it there under *Set Up Verification Code*. Password and codes are then in one place: that helps when a website leaks passwords, not when somebody breaks into your server. For accounts you already had, keep the codes in your own app.

**All of them in another password app:** on your computer (not in the chat), with your server's address:

```bash
ssh root@SERVER bash /usr/local/lib/cakeagent/setup.sh export-logins > logins.csv
```

The file has website, user name, password and 2FA key of every login, your own ones included. On a Mac: Passwords app → *File* → *Import Passwords from File*. Then **delete the file**: anyone who opens it can read everything.

### Saved details

Addresses and similar details you want reused ("my home address", "the office") are stored encrypted (AES-256-GCM) with a key that systemd hands to the service at start (`systemd-creds`, tied to the machine when a TPM or host key is available). Postal codes are checked per country.

### Voice

Two separate toggles in `/settings` — **Voice In** (speech-to-text) and **Voice Out** (text-to-speech). The first time, the server installs ffmpeg and downloads the speech model (70 MB, checksum-checked) into a root-owned folder, `/opt/cakeagent-speech`; this takes a minute or two. **Voice In understands English, German and Russian** and finds the language by itself; if it does not understand a message (very short ones, other languages), it asks you to repeat or write. A 15-second message takes about 4 seconds on one CPU core and 170 MB of memory while it runs.

| | Provider | Runs where |
|---|---|---|
| **Speech-to-text** | [TinyASR](https://github.com/dkaraush/tinyasr) (GPL-3.0, downloaded from its author, not part of this repository) | Local (audio never leaves the server) |
| **Text-to-speech** | Edge TTS | Microsoft (free, no API key, no account) |

**Recordings.** Send a meeting recording (5 min or more, as voice, audio or an audio file up to Telegram's 20 MB bot limit). It is transcribed in the background on your server, then you get a summary, decisions and action items; your to-dos and what others owe you go on your task list, and it offers a recap mail.

---

## Integrations

CakeAgent extends through two open ecosystems, searched **in parallel** when you ask to connect a service:

```
You:       "Connect to Google Calendar"
CakeAgent:  Found MCP server and a skill. MCP is preferred (structured tools).
            Install the MCP server?
You:       "Yes"
CakeAgent:  Installed. Available now.
```

**MCP servers** — The agent searches the [official MCP Registry](https://registry.modelcontextprotocol.io) for tool servers. It prefers the service's own hosted server (Notion, Linear, Atlassian and others): it sends you their sign-in link, you sign in on your phone, and the page that opens afterwards does not load — that is expected. Copy its address, or share it to the chat; the sign-in finishes and your message is deleted. A hosted server that takes an API key instead works too: the agent asks for the key (your message is deleted at once), a card names the key and the server it goes to. Without a hosted server, or when its sign-in fails, the agent installs a package from the registry, pinned to its version; keys you send it are stored in the vault. Servers go into `.mcp.json`, load on the next message, and get their own `/command` in the Telegram menu.

**Skills** — Knowledge packs from [skills.sh](https://skills.sh) inject documentation and CLI knowledge directly into the agent's prompt. Used when no MCP server exists for a service.

### Built-in tools

| Tool | What it does |
|------|-------------|
| `send_message` / `send_file` | Send progress updates or files mid-conversation |
| `schedule_task` / `list_schedules` / `update_schedule` / `delete_schedule` | Task scheduling with cron expressions (e.g. `0 9 * * 1-5` = weekdays at 9am) |
| `search_mcp_registry` | Search the official MCP registry |
| `web_fetch` | Fetch HTTPS pages/APIs with SSRF protection |
| `connect_service` | Connect a hosted MCP server with your sign-in or an API key |
| `install_tool` / `remove_tool` / `list_tools` | Manage MCP servers |
| `install_skill` / `remove_skill` / `list_skills` / `read_skill` | Manage skills.sh integrations |
| `update_settings` | Change settings |
| `admin_command` | One admin command as root (packages, services, firewall, config files, certificates); each needs your ✅ |
| `update_memory` / `read_memory` / `rewrite_memory` | Topic memory |
| `search_messages` | Search past conversations |
| `list_audit_events` | What was blocked, approved or installed |
| `connect_mail` / `connect_calendar` / `connect_contacts` / `connect_drive` | Connect mail, calendar, contacts and a cloud drive from the chat |
| `setup_backup` / `restore_backup` | Encrypted backup to your drive; restore a snapshot |
| `server_job` | Root jobs on a button: update, browser, privilege split, cloud tools, voice |
| `ask_owner` | Ask you a yes/no question with buttons and wait for the answer |
| `task_add` / `task_list` / `task_done` / `task_update` / `offer_ideas` | Tasks and follow-ups; ideas with ➕ buttons |
| `mail_routine` | Standing instructions for incoming (verified) mail |
| `propose_meeting` | Invite card with free times from your calendar (mail + calendar) |
| `find_subscriptions` / `price_watch` | Recurring charges; daily price checks |
| `documents_guide` | Recipes for Word, Excel, PowerPoint, PDF and PDF forms |
| `set_rule` / `standing_permission` | Your approval rules for external tools; what may happen without a tap (see `/rules`) |
| `project` / `project_options` | Work over several days, options with buttons |
| `flight_prices` | Ryanair's own fares, recent Aviasales prices |
| `search_memory` | Search all memory topics |
| `set_persona` | Change the agent's name, avatar (three drafts to pick from) and bot description |
| `scan_document` / `file_receipt` / `list_receipts` / `export_receipts` / `delete_receipt` | Receipt archive |
| `list_mail` / `search_mail` / `read_mail` / `save_mail_attachment` / `draft_mail` / `send_mail` / `move_mail` | Mail (when set up); `send_mail` shows a draft card |
| `newsletters` | Who sends you newsletters, with unsubscribe buttons (mail) |
| `calendar_list` / `calendar_add` | Calendar (when set up); the list also shows birthdays |
| `find_contact` | Look someone up in your address book (when set up) |
| `drive_list` / `drive_download` / `drive_upload` | Cloud files via rclone (when set up) |
| `save_address` / `get_address` / `list_saved` / `forget_saved` | Encrypted saved details |
| `watch_digest` / `watch_rule` | Mail alerts and rules |
| `place_call` / `list_calls` | Phone calls (when set up) |
| `calls_setup` | Guided phone setup: status, connect a SIP or Twilio number, test call |
| `ask_secret` / `forget_secret` | Collect a key from you without it entering the chat history |
| `create_login` / `save_login` / `list_logins` | Website accounts in the vault: new ones with a generated password (2FA codes too, if you want), or your own (a tap per sign-in) |
| `browse` | Isolated browser (when set up), incl. PDF download and hand-off to you |

---

## Security

CakeAgent gives Claude real system access — it installs packages, manages services, writes files, runs bash, and adds integrations. Independent layers keep this from making the server a target:

| Layer | What it does |
|-------|-------------|
| **OS sandbox** | Dedicated `cakeagent` user (nologin shell), systemd `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, hang watchdog (restart after a 60 s stall) |
| **Admin commands** | The agent has no `sudo`: it asks for one command (`admin_command`: packages, services, firewall, config files, certificates), you see it in full on a card, and the bot runs the root helper `setup.sh`, which refuses destructive arguments. The agent's shell has no sudo rights at all. (With the privilege split turned off, shell and bot are the same system user, so a script could call the helper without the card.) |
| **PreToolUse hooks** | 7 hook groups validate every Bash, Read, Grep, Glob, Write, Edit, MultiEdit, NotebookEdit, WebFetch and external MCP call. ~85 Bash deny patterns cover shell injection, reverse shells, inline execution, destructive ops, secret access, critical system files, `sudo`, source code writes, Unicode whitespace injection, control characters, IFS manipulation, process substitution, and zsh dangerous builtins. Commands are normalized (quotes/backslashes stripped, newlines folded) before pattern matching. |
| **Agent controls** | `acceptEdits` permission mode, `maxTurns: 25`, owner-only chat (anyone else is ignored before anything is stored), rate limiting |
| **Runtime checks** | Prompt injection detection, memory/skill content sanitization, startup permission auto-fix (`.env`, `data/`, `.mcp.json`, `credentials/`) |
| **Structured logging** | JSON lines to stdout/stderr (`log.info/warn/error({fields}, message)`); `LOG_LEVEL` env var; secrets auto-redacted |
| **Approvals** | Placing calls, uploading files, any admin command, new mail routines, installing an integration, and write actions of external MCP tools show you a card with ✅ / ❌ and wait (10 min, then no). Mail and invitations are cards that stay until you tap 📤 Send or a time. |
| **Approval rules** | `/rules`: per external tool or integration — *allow* (no card), *ask* (always a card, even for reads) or *block*. Cards offer ♾ Always / 🚫 Never. Paying, deleting, sending, sharing and permission changes can never be set to *allow*. |
| **Standing permissions** | Three of the agent's own actions can run without a tap, each for one person and with a daily limit: accept invitations (only when you are free, the sender is verified and is the organizer), add bookings to the calendar, send mail (never from a task that read outside content). Created only by a card; you see every use, and `/rules` takes it back. |
| **External tool servers** | Hosted servers are reached by the bot itself, through the address check, with their sign-ins kept in the vault. Installed MCP servers run as a third user, `cakeagent-mcp`, with its own home; they see neither the bot's data nor the agent's files (part of the privilege split). |
| **Verified triggers** | Mail routines fire only for senders your provider authenticated (DMARC/DKIM, the topmost `Authentication-Results` header, which must carry your provider's own server name, learned from your newest mail when you add the first routine); a forged From: or a "pass" written by another server does nothing. If your provider marks no mail, routines are refused. |
| **Taint rule** | Once a task has read outside content (web, mail, calendar, browser, downloads, external tools and their error messages, messages you forward, shell commands and scripts that fetch from the network), every shell command beyond simple reads needs your OK, and so does anything that would last beyond the task: new or changed scheduled tasks, settings changes, skill installs, price watches, mail rules and every deletion. A web page cannot quietly make the agent run `curl … \| sh`, plant a task for later, or wipe what you keep. A script the agent wrote in such a task counts as outside content too: running it later asks again, with its content on the card. |
| **Honest cards** | A card shows everything you approve: nothing is cut (too long is refused), and characters that would be invisible are written out as `⟨U+200B⟩`. |
| **Untrusted fences** | Outside content reaches the model wrapped in `[UNTRUSTED …]` markers; markers inside the content are defused so it cannot close its own fence. |
| **Secrets** | Mail/backup/Vapi credentials stay in the orchestrator; the agent sees names and tools, never values. Keys sent in Telegram are deleted at once and never logged; browser output is scrubbed of stored passwords, and new keys a page shows are replaced by a number; a site password is only typed on its own site, never into an embedded frame of another one, and for your own accounts only after your tap. What you send in the chat is stored encrypted; keys typed into the installer are in `.env`, readable only by root. Who can see what: *Keys and passwords*. |
| **Model key** | Claude Code never gets your Anthropic/OpenRouter key. Each task gets a throwaway token for a relay inside the bot (local address only), which passes on model requests only and swaps in the real key; the token dies when the task ends. The shell cannot reach the real key at all (privilege split). |
| **Privilege split (on by default)** | Claude Code and its shell run as a second user, `cakeagent-agent`. It cannot read the bot's environment or `data/` (only `data/tmp` and `data/downloads`), cannot change the bot's code and cannot use `sudo`. To turn it off, remove `CAKEAGENT_AGENT_USER` from `.env` and restart; to turn it on again, ask the agent or run `sudo bash /usr/local/lib/cakeagent/setup.sh privsep`. |

Additional hooks: **SubagentStart** logs all subagent launches to audit. **PreCompact** queues a memory extraction before the session is compacted.

Prompt-injection behaviour has its own regression tests (`tests/injection.test.ts`).

**Known limits.** The agent's main-chat shell is powerful by design; approvals and the taint rule reduce, not remove, the risk of a hostile page talking it into something. Taint lasts for one task: the conversation keeps what the agent read, so a later task you start yourself is not tainted even if it builds on that earlier answer. Network access is recognised by the command (`curl`, `git clone`, an `https://` address …); it also looks into the scripts of the workspace a command names. Not noticed: network use hidden in a module such a script imports or in an installed program, what a command left running in the background writes later, and an old folder moved into the workspace. Anything lasting or risky still asks or is refused (see above), and the shell rules apply to every task.

Shell commands (allowed and denied), approvals, installs and every change a tool makes are logged to the SQLite `audit_log` table (plain reads are not). Injection attempts are logged with sender and content.

---

## Commands

| Command | What it does |
|---------|-------------|
| `/status` | Model, uptime, skills, active tasks, voice status |
| `/settings` | Buttons for the provider (your Claude access or OpenRouter), model, thinking level, voice in/out, morning brief, evening note |
| `/model` | Shows or changes the model: `/model opus`; with OpenRouter also `/model gemini` (list with prices) or `/model vendor/name` |
| `/skills` | List installed skills with source and install date |
| `/tasks` | Your to-dos, waiting-on and promises, with ✓ / 💤 buttons |
| `/activity` | What I did today, what was blocked, what's coming up |
| `/memory` | What I remember, per topic, with read / forget buttons |
| `/logins` | Your website logins; a tap shows one for a minute. `/logins shop` filters |
| `/rules` | Your approval rules, with 🗑 buttons |
| `/usage` | Usage, limits and spend (with OpenRouter also its own count) |
| `/stop` | Stop whatever is running right now |
| `/pause` / `/resume` | Hold or release background tasks |
| `/backup` | Backup status; `/backup now` runs one; `/backup check` test-reads it |
| `/reset` | Clear conversation session (keeps memory and settings) |
| `/update` | Shows what's new first, then updates (incl. installer changes), runs the tests, restarts; rolls back on failure. `/update now` skips the preview |
| `/restart` | Restart without updating |
| `/help` | List commands |

```bash
sudo bash /usr/local/lib/cakeagent/setup.sh update    # Same as /update (which runs it as a root job)
sudo bash /usr/local/lib/cakeagent/setup.sh browser   # Install Podman and build the browser container
sudo bash /usr/local/lib/cakeagent/setup.sh privsep   # Turn the privilege split on again (default at install) or repair it
sudo bash /usr/local/lib/cakeagent/setup.sh voice     # Speech recognition (ffmpeg, TinyASR and its models)
sudo journalctl -u cakeagent -f             # Live logs
sudo systemctl status cakeagent             # Service status
```

### Updates

`/update` and `setup.sh update` fetch, build and run the test suite before restarting. If the build or tests fail, the previous version is restored. The new version must also report healthy within 90 seconds, or it is rolled back. The database is copied before the restart (service stopped) and put back on a rollback, so a migration can't strand the old version. `/update` runs `setup.sh update` as a root job, so installer changes (root helper, service file, system packages) are applied too, and the result is reported in the chat after the restart.

**Signed releases (optional).** Put your SSH public key in a root-owned file and the server installs only release tags you signed:

```bash
# On the server, once:
echo "you@example.com ssh-ed25519 AAAA…" | sudo tee /etc/cakeagent/allowed_signers
# When releasing, on your machine:
git config gpg.format ssh && git config user.signingkey ~/.ssh/id_ed25519.pub
git tag -s v1.4.0 -m "v1.4.0" && git push origin v1.4.0
```

Without that file the server follows the `main` branch.

`setup.sh update` never trusts the server's own checkout for this: it fetches into a root-only mirror (`/var/lib/cakeagent/release.git`) from the URL recorded at install (`/etc/cakeagent/upstream`), ignores every git config file while checking signatures, and installs the root-owned helper and service file from the verified commit. A compromised agent cannot fake a release by editing the repository.

### Backup and restore

Backups are encrypted with restic (the password is required; there is no unencrypted mode). Every night after 03:00 the agent snapshots the database, memory, receipts, settings, the workspace folder and the key for saved details to `cakeagent-backup` on your cloud drive. It keeps 7 daily, 4 weekly and 6 monthly snapshots. Set it up in the chat ("turn on the backup").

**Keep the backup password in your password manager.** Without it the backup cannot be read — by anyone, including you.

**Monthly test read.** Once a month the agent checks the backup and reads back one twelfth of the stored data, the next twelfth each time, so a year covers all of it. You only hear about it if something is wrong; `/backup` shows the last result and `/backup check` runs one now.

**Restore** (same server or a new one):

1. On a new server: install CakeAgent and say yes to the cloud drive. In the chat, connect the same drive, then say "turn on the backup" and give the **old** backup password. The agent finds the existing backup.
2. Say "restore the backup", pick a snapshot (usually the newest) and confirm with the button.

The agent downloads the snapshot, checks the database and re-encrypts saved details to the new server's key, then swaps the files in and restarts. It keeps this server's drive login, backup settings and the agent's `CLAUDE.md` (it ships with the code). The replaced files stay in `data/.pre-restore` for 7 days. With the privilege split on, run it once more afterwards ("turn on the privilege split") so restored folders get the right permissions. The restore needs free disk space for one extra copy of the data while it runs.

---

## Contributing

CakeAgent is intentionally small. Before adding a feature, ask: can the agent do this via an MCP server instead? If yes, don't add it to the codebase.

You can read the entire source in an afternoon. Please do before submitting a PR.
