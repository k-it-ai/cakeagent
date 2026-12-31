# CakeAgent

## Purpose
Minimal, secure personal AI assistant built on the Claude Agent SDK. Connects to Telegram, runs agents via `query()`, manages integrations via MCP + skills.sh, supports voice. Optional: mail/calendar/files, receipts, phone calls (Vapi), isolated browser, encrypted backup.

## Tech Stack
- **Runtime**: Node.js 22+ (ESM)
- **Agent**: `@anthropic-ai/claude-agent-sdk` — `query()`, `createSdkMcpServer`, `tool()`, hooks
- **Storage**: `better-sqlite3` (SQLite with WAL mode)
- **Validation**: `zod` (v4, peer dep of Agent SDK)
- **Telegram**: Raw `fetch()` — no framework, 0 deps
- **Mail/Calendar/Contacts**: `imapflow` (IMAP IDLE), `nodemailer` (SMTP + MailComposer), `tsdav` (CalDAV, CardDAV)
- **External CLIs (optional)**: `rclone` (cloud files), `restic` (backup), `podman` + agent-browser + Chromium headless shell (browser), `rsvg-convert` (avatar)
- **Voice (optional)**: `edge-tts` for TTS (bot's venv, version pinned), local TinyASR for STT (English, German, Russian): the author's WebAssembly build and models from one pinned commit, sha256-checked, downloaded by the `voice` root job into root-owned `/opt/cakeagent-speech` — no API keys, no compiler
- **Security**: `src/security.ts` (URL/IP validation), `src/scheduler.ts` (schedule advancement)

## Directory Layout
```
src/watchdog.ts     — Hang detection: worker thread kills the process if the main loop stalls 60s
src/index.ts        — Orchestrator: poll loop, routing, debounce, cron scheduler, memory extraction, .env loading, system tasks, shutdown
src/agent.ts        — Agent SDK wrapper: query(), session resume, streaming
src/tools.ts        — In-process MCP server: core tools (schedule/skills/MCP/memory/search/audit/web_fetch) + feature tools via extraTools
src/cron.ts         — 5-field cron parser + @nicknames + cronToHuman()
src/hooks.ts        — Security hooks: 7 PreToolUse matcher groups + PostToolUse/PostToolUseFailure (taint) + SubagentStart + PreCompact
src/store.ts        — SQLite: every table of every module is created in initDb; CRUD (messages, schedules, KV, audit, skills); monotonic message_seq
src/voice.ts        — STT (starts stt.ts) + TTS (edge-tts); temp files in a private 0700 folder per job
src/stt.ts          — Speech recognition as a process of its own (env: only PATH): ffmpeg → language → TinyASR in WebAssembly
src/types.ts        — Shared types + validation constants
src/security.ts     — URL/IP validation, canonicalPath, safeFetch/readLimited, no-follow file reads, writeShared (files the agent may read)
src/scheduler.ts    — nextRunOf (one place for cron/interval/once), advanceScheduledTask
src/provider.ts     — Auth provider detection (subscription / API key / OpenRouter), model ids, child env (pure; no storage)
src/settings.ts     — /settings menu, provider switch (`modelEnv()`: .env or OpenRouter with the key from the vault), /model: OpenRouter's model list, search, prices
src/keyrelay.ts     — Loopback model-key relay: per-run token for Claude Code (each run keeps the provider it started with), real key added in the orchestrator
src/usage.ts        — Usage log, rate-limit windows, 80% warn / 90% pause, /usage report, lanes type
src/approvals.ts    — Telegram approval cards (ap:<id>:y|n), 10-min timeout, ask_owner tool
src/policy.ts       — Taint sources, Bash/MCP approval rules
src/memory.ts       — Memory v2: index + topic files in data/memory/
src/vault.ts        — AES-256-GCM vault (key via systemd credential), address validation
src/connectors/     — mail.ts (IMAP/SMTP), dav.ts (login, client cache and text lines shared by CalDAV and CardDAV), calendar.ts (CalDAV, mailed .ics files), contacts.ts (CardDAV, read-only, birthdays), drive.ts (rclone), tools.ts (agent tools), setup.ts (connect_mail, connect_calendar/connect_contacts from one table: presets, login test), drivesetup.ts (connect_drive: rclone non-interactive config, OAuth paste-back, iCloud 2FA; built as `cloud_new`, replaces `cloud` only once it lists the drive)
src/receipts.ts     — Receipt archive, duplicate check, CSV export, fileChecked
src/scan.ts         — Document scan: pdftotext text layer, fast→strong model escalation, field sanitising
src/secrets.ts      — Keys + website logins in the vault; Telegram capture mode (message deleted, never stored); scrubSecrets
src/totp.ts         — 2FA codes (RFC 6238), setup keys as otpauth:// addresses
src/pagekeys.ts     — Keys in page text → "[hidden key 3]" before the model reads it
src/logins.ts       — /logins (lg:): one login for a minute, message edited in place
src/export.ts       — Logins as CSV; run by `setup.sh export-logins` (root, not in sudoers)
src/watchers.ts     — Mail IDLE watcher, importance (rules → signals → tool-less triage, which also reads parcels and bookings), feedback, calendar reminders
src/unsubscribe.ts  — Newsletter senders (KV unsub:<hash>), unsubscribe buttons (un:): one-click POST → mail → link
src/calls.ts        — Vapi outbound calls: validation, assistant config, polling, place_call/list_calls, calls_setup (SIP/Twilio import, test call)
src/browser.ts      — agent-browser in rootless Podman; container/browser.Containerfile
src/persona.ts      — SVG avatar check + render, set_persona
src/backup.ts       — Nightly restic backup, monthly test read (check --read-data-subset=N/12), /backup
src/restore.ts      — setup_backup / restore_backup tools; restore into data/.restore, vault re-encryption, swap, restart
src/jobs.ts         — admin_command (one root-helper call per card) + root jobs (cakeagent-job@<name>: update, browser, privsep, cloudtools, voice): server_job tool, status polling, onJobDone follow-ups
src/update.ts       — /update preview (target: signed tag or branch, commit list), health marker; the update itself is the root job
src/privsep.ts      — Privilege split (on by default): spawn Claude Code as cakeagent-agent via sudo
src/mcpproxy.ts     — Hosted MCP servers always, local ones under privsep (as cakeagent-mcp via sudo): relayed in-process (McpServer per run, pooled clients)
src/mcpauth.ts      — Hosted MCP sign-in: OAuth with PKCE, loopback redirect pasted/shared back (oauth_reply), client + tokens in the vault
src/rules.ts        — Approval rules (allow/ask/block per MCP tool or integration), never-allow list, /rules, set_rule; standing permissions (own actions, per person)
src/tasks.ts        — Tasks (todo/waiting/promised), /tasks buttons (tk:), offer_ideas (id:), parcels (waiting tasks, source parcel:<number>)
src/routines.ts     — Mail routines: verified sender (Authentication-Results), daily cap, one-shot tainted task
src/money.ts        — find_subscriptions (recurring receipts), price_watch (constrained daily task, [QUIET])
src/projects.ts     — Projects over days: goal (owner's words) + notes/options (untrusted), one tainted background step a day ([PROJECT], prompt built when it runs), option buttons (pj:)
src/travel.ts       — flight_prices: Ryanair fare finder, Aviasales (Travelpayouts token)
src/replies.ts      — Prepared ahead: reply drafts, reminders for unanswered mail (tool-less runs → draft cards), meeting briefs ([MEETING PREP], reading tools only)
src/activity.ts     — /memory (mm:) and /activity
src/documents.ts    — documents_guide: tested recipes; Python in /opt/cakeagent-docs
src/drafts.ts       — Draft cards (dr:), invite cards (iv:, iMIP) and event cards (ev:: answer an invitation, cancellation, booking); the tap is the approval
container/egress-proxy.mjs — Browser egress filter (public addresses only), runs inside the browser container
channels/telegram.ts — Raw fetch Telegram adapter (retry, HTML, chunking)
workspace/CLAUDE.md — Agent identity + rules (not this file); workspace/ is the agent's working folder
data/skills/        — Installed skill content (.md) + index.json
data/memory/        — Memory topic files
data/receipts/      — Receipt archive (YYYY/MM)
data/rclone/        — rclone config (orchestrator only)
```

## Build / Run / Test
```bash
npm install          # Install dependencies
npm run dev          # Development (tsx) — .env must be readable by service user
npm run build        # Compile TypeScript
npm start            # Production (node dist/)
npm run typecheck    # Type-check only (code and tests)
npm test             # Run test suite (tsx)
```
`tests/real-*.test.ts` run against real tools (restic/rclone, Radicale, dovecot + aiosmtpd, TinyASR, ffmpeg, pdftotext, the document libraries) and boot the orchestrator against a fake Telegram API; each skips itself when its tool is missing. The browser container test is opt-in (`BROWSER_TEST=1`, built image): it uses the production container name. Point them at a venv/binary with `DOCS_PYTHON_TEST`, `RADICALE_PYTHON_TEST`, `SMTP_PYTHON_TEST`, `SPEECH_DIR`.

## Key Conventions
- ESM only (`"type": "module"`) — use `.js` extensions in imports
- No framework dependencies for HTTP — raw `fetch()` everywhere
- In-process MCP server via `createSdkMcpServer` — no child process IPC
- Two integration paths: MCP servers (runtime tools) and skills.sh (CLI-based, knowledge-driven)
- Skills stored in `data/skills/`, loaded into prompt as `[SKILLS]` block (lazy summaries, `read_skill` on demand)
- `[MEMORY]` and `[SKILLS]` go to the chat session only when new, changed or after a compaction (KV `chat_context_sent`)
- Small internal jobs (mail triage, document scan, memory extraction) go through `internalRun` in index.ts (`internal: true`): a two-line system prompt instead of workspace/CLAUDE.md
- The owner's messages are taken in one by one apart from the poll loop (`takeIn` in index.ts; noted in KV `inbox` until stored), so `/stop`, buttons and secrets never wait for a voice message
- `acceptEdits` permission mode — never `bypassPermissions`
- Claude Code loads no settings files (`settingSources: []`): workspace/CLAUDE.md is passed as the system prompt, its built-in tools are listed in `BUILTIN_TOOLS` (agent.ts)
- Personal agent: only the owner's own chat (TELEGRAM_CHAT_ID) is read; every other chat and button press is ignored. No group chats
- `workspace/CLAUDE.md` is read-only for the agent — memory goes to `data/memory/<topic>.md`
- Two lanes: `chat` and `background` (one run each at a time); `/stop` aborts all runs, `/pause` holds background work. The bot's own small jobs (triage, drafts, memory, mail invoices) take turns through `helperTurn` in index.ts; never await one from inside a run
- Small servers (below 1.8 GB of memory, or `SMALL_SERVER=1`): tasks and helper jobs start only while nothing else runs; the chat never waits. The installer offers a 2 GB swap file when there is none
- Settings hot-reloaded from `data/settings.json` per invocation
- Who answers: always ask `activeProvider()` / `modelEnv()` (settings.ts), never `process.env`; .env holds the installation's provider, KV `model:provider` = `openrouter` the owner's switch
- Models other than Claude cannot read `tool_reference`: `providerEnv()` sets `ENABLE_TOOL_SEARCH=false` for them, so every tool is described in each request (~95 KB)
- `package-lock.json` keeps a `libc` entry for each Linux copy of Claude Code, else npm installs two (300 MB each). npm 10 drops the entries when it rewrites the file: after a dependency change run the tests, they say so
- Another provider or vendor means `newConversation()` (thinking blocks belong to one account and model)
- Cron scheduling via `src/cron.ts` — 5-field cron expressions
- System tasks (morning check-in, evening note, dream) created on first boot via `ensureSystemTasks()` in index.ts; prompts updated on code change
- Auto memory extraction runs every N conversations — a silent background run (memory tools only), queued after the answer, never awaited by the chat; `/stop` ends it
- Missed scheduled tasks recovered on startup (one-shot fire, recurring advance); invalid cron pauses. A stop of the service (`stopping` in index.ts) leaves an unanswered message and a running task due: both run after the next start, a message once (`chat_resumed`)
- Task queue prevents dropped tasks when a lane is busy
- Feature tools (mail, receipts, calls, browser, …) are registered only when configured in `.env`
- Nightly backup (restic) runs in the orchestrator, the safe update (tests, rollback, health marker) as a root job; neither in the agent
- Chat setup: settings from the chat go to KV `config:<ENV>` (plain values) and the vault `secret.<name>` (passwords); `configValue()` reads .env first, then KV, then vault

## Security
- Dedicated `cakeagent` system user with nologin shell
- systemd: `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `ProtectKernelModules`, `ProtectControlGroups`, `ProtectClock`, `ProtectProc=invisible`, `LockPersonality`, `RestrictRealtime`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK`, `PrivateDevices` (plus `/dev/net/tun` for Podman's network), `UMask=0077` (no `NoNewPrivileges`/capability bounding: the scoped sudo helper needs setuid; no `ProtectHostname`/`ProtectKernelTunables`: rootless Podman cannot start a container under them)
- **Watchdog**: `src/watchdog.ts` — a worker thread kills the process when the main event loop stalls for 60s; `Restart=always` restarts it (`Type=exec`; Node cannot write to systemd's notify socket without a native module)
- **Structured logging**: JSON lines to stdout/stderr via `src/logger.ts` (`log.info/warn/error({fields}, 'message')`); set `LOG_LEVEL=debug|info|warn|error` (default: info); secrets auto-redacted
- **Design tradeoff**: `ReadWritePaths=/opt/cakeagent /usr /var /etc` is broad (defeats `ProtectSystem=strict` partially) to allow `install-config` to write systemd/nginx/etc configs. Narrowing would break the helper's purpose. Documented residual risk: a compromised main agent could write to any of these trees via `sudo install-config`. Mitigated by: helper validates target paths and rejects critical files.
- Sudoers whitelist, for `cakeagent` only (with privsep `cakeagent-agent` has no sudo rights): `bash /usr/local/lib/cakeagent/setup.sh <sub>` with the subcommands `apt-get`, `apt`, `systemctl`, `nft`, `iptables`, `ip6tables`, `ufw`, `firewall-cmd`, `fail2ban-client`, `netfilter-persistent` (argument-checking wrappers), `install-config`, `remove-config`, `certbot`, `harden-sshd`, `run-job`. The orchestrator calls it, always after a card: `admin_command` / `server_job` (`src/jobs.ts`). `sudo` in Bash is denied. The helper is the one place that checks admin arguments. Without privsep a script the agent runs shares the uid and could call the helper itself (documented limit)
- `setup.sh install-config <path>` writes validated config files to allowlisted `/etc/` prefixes (nginx, apache2, caddy, systemd units/timers/sockets, sysctl.d, apt sources/prefs/keyrings, prometheus, grafana, alertmanager, logrotate, fail2ban, ufw apps, nftables, certbot cli.ini, letsencrypt hooks). Critical files (sudoers, shadow, ssh, pam.d, cron.d, ld.so.preload, hosts, resolv.conf, fstab, cakeagent.service, sysctl.conf) hard-denied in the helper (and in Bash/Write hooks). Content comes on stdin only (from the approved card). Resolved target revalidated after parent mkdir to catch symlinked-parent swaps.
- `setup.sh certbot <args>` — wraps certbot, strips hook flags (`--pre-hook`, `--deploy-hook`, etc.) and path-redirection flags (`--config`, `--config-dir`, `--work-dir`, `--logs-dir`, `--cert-path`, `--key-path`, `--nginx-*`, `--apache-*`) that would allow RCE-as-root via sudoers. Renewal hooks go to `/etc/letsencrypt/renewal-hooks/{pre,deploy,post}/` via install-config instead.
- `setup.sh harden-sshd` — installs fixed known-safe `/etc/ssh/sshd_config.d/99-cakeagent-hardening.conf` (no user input — prevents foot-gun directives), validates via `sshd -t`, reverts on failure, reloads sshd. Arbitrary sshd_config writes never allowed. **Checks for existing `authorized_keys` before disabling password auth to prevent lockout.**
- Podman (rootless) is the container runtime, not Docker — the agent never joins the `docker` group (root-equivalent) and never runs a privileged daemon.
- `systemctl reload ssh` allowed — ssh.service ExecReload runs `sshd -t` before HUP. `stop`/`restart`/`disable`/`enable`/`mask` on ssh/sshd/networking blocked. `systemctl * ssh.socket` also blocked.
- **Checks fail closed**: Claude Code runs the tool when a hook throws, so every PreToolUse hook is wrapped (`closed` in hooks.ts) and answers deny; a failed taint check counts as outside content
- **Checks stay quick**: they run in the bot's process, which the watchdog ends after 60 s. Outside text only goes through patterns whose time grows with its length (`tests/slow-input.test.ts`); one command gets 20,000 path lookups (`PathLookup`)
- 7 PreToolUse matcher groups + PostToolUse and PostToolUseFailure (taint) + SubagentStart + PreCompact:
  - Global allowlist for constrained runs (memory extraction, system tasks)
  - Bash: ~85 deny patterns covering `sudo`, shell injection, sensitive reads, destructive writes, `/proc`/`/dev` secrets, Unicode/control-char bypasses. Commands normalized (quotes/backslashes removed, newlines folded).
  - External MCP (`mcp__`): owner rules (block/ask/allow), reads free, changes need an approval card
  - Read: sensitive paths + data-root (except downloads/tmp)
  - Grep/Glob: search root restricted to the workspace + `data/downloads` + `data/tmp`; sensitive glob patterns + unsafe globs (`..`, `~`, `$`, absolute) blocked
  - Write/Edit/MultiEdit/NotebookEdit: protected paths
  - WebFetch (built-in): URL validated via `isSafeOutboundUrl` (defense-in-depth; not in SDK allowlist)
- Symlink-aware path checks via `canonicalPath` (realpath nearest existing ancestor) in hooks and store
- SSRF guard on outbound fetch (`safeFetch`): manual redirect following, DNS resolution on every hop, rejects private/loopback/link-local/CGNAT/multicast/reserved IPv4 and IPv6 (ULA, link-local, 6to4, Teredo, NAT64)
- Outbound file validation: `send_file` only from the workspace, `data/downloads`, `data/receipts` or `data/tmp`; revalidated immediately before upload (catches parent symlink swap)
- SubagentStart hook logs all subagent launches to audit_log
- PreCompact hook queues a memory extraction from the recent messages before the session is compacted
- Bash commands normalized (quotes/backslashes removed, newlines folded) before deny-pattern matching
- Settings validated: model, thinkingLevel, voiceTtsVoice checked against allowed values
- Skill content capped at 50 KB; memory topics 8 KB each (profile 2 KB), 80 topics max
- Atomic writes for settings.json, skills/index.json, memory topic files, config files (unpredictable `wx` temp, `rename`)
- Prompt injection detection: flagged messages get security warning prepended
- Memory/skill content sanitized via `sanitizeMemory()` before storage (strips credential/injection lines)
- Rate limiting persisted in SQLite; shell commands (allowed and denied), approvals, subagents and every change a tool makes are logged to audit_log (secrets redacted); plain reads are not
- Owner only: a message or button counts only when both chat id and sender id equal TELEGRAM_CHAT_ID (a private chat); everything else is dropped before storage
- Concurrency guard per lane (`busy.chat` / `busy.background`)
- `.env` permission check on startup (refuses to start if not 600; root-owned file read by systemd, else all its values are loaded into process.env); an invalid `CAKEAGENT_AGENT_USER`/`CAKEAGENT_MCP_USER` stops the start
- `unhandledRejection` handler with audit logging (secrets redacted)
- Message cursor: SQLite `message_seq` (AUTOINCREMENT) and KV `chat_cursor`; survives pruning. The chat session id is KV `session`
- **Approvals**: place_call, drive_upload, admin_command, mail_routine add, set_rule allow, install_tool, and non-read external MCP tools wait for a Telegram ✅/❌ card (10-min timeout → deny); wait time excluded from the run deadline, also while a card is open; open cards and secret captures end with their run (Stop, timeout), and a run that is over opens none (`state.over`). A card shows its whole text: a detail over 3000 characters is refused, never cut; `literal()`/`cardLine()` (security.ts) keep backticks from closing the block and write invisible characters out as `⟨U+…⟩` — use them for every card. Telegram opens links for a preview before any tap: off on cards (`sendButtons`, `editMessage`), mail and calendar alerts, and for runs that read mail but have no web tool (`mayPreview`); on for chat answers and project options
- **Cards instead of waits**: send_mail → draft card (📤/✏️/🗑), propose_meeting → invite card (3 free slots, iMIP .ics). Stored in SQLite `cards`; the orchestrator sends exactly what was shown; a double tap sends once; a button only acts on its own message (ids repeat after a restore)
- **Event cards**: from the mail's calendar file (`parseMailedEvent`) or the triage's clamped `booking`; one card per uid, version and kind, a newer one closes the older; guests, organizer, alarms and attachments never reach the calendar; the answer goes to the ORGANIZER of the file, shown on the card when it is not the sender; counts toward the 20 mails/h; single dates of a series are not handled (normal alert)
- **Unsubscribe**: only the List-Unsubscribe header, never links in the body; POST through `safeFetch` without redirects, only when the sender offers one-click; mail subject only a code or a request to leave, fixed body
- **Approval rules** (`src/rules.ts`): KV `approval_rules`; tool rule beats integration rule; NEVER_ALLOW (pay/delete/send/share/permission… word parts) can't be allowed; own `cakeagent:` tools can only be blocked
- **Standing permissions** (`src/rules.ts`, KV `standing_permissions`): only accept_invites, add_bookings, send_mail; created only by an approval card, one address (add_bookings also a domain), daily limit. Events need `verifiedSender` (routines.ts), a free slot that could be checked, a single date and organizer = sender; mail only from an untainted run to one recipient. Every use is shown and audited; an accepted event keeps a button to undo it
- **Projects**: the goal changes only by the owner (card when tainted); a step may write only its own project's notes and options; a button puts a message with numbers only into the chat, never text from a website
- **Mail written ahead** (`src/replies.ts`): tool-less run over fenced mail, text with placeholders is dropped, 15 replies/day, 3 reminders/day, one reminder per conversation in 30 days; goes out only by the 📤 tap. ✏️ hands the draft to the next chat run as untrusted data (and taints it)
- **MCP user**: with privsep, stdio MCP servers run as `cakeagent-mcp` (`sudo -n -u cakeagent-mcp --preserve-env=NAMES`), home `/var/lib/cakeagent-mcp` 0700, own subuid range 300000–365535 for rootless podman, `.mcp.json` 0600
- **Browser egress**: Chromium only through `container/egress-proxy.mjs` (net.BlockList, plus the server's own addresses via `EGRESS_BLOCK`; resolve once, connect to the checked IP); WebRTC non-proxied UDP off; image label `cakeagent.browser.version` — outdated images refused and rebuilt, weekly refresh
- **Browser build**: `chromium-headless-shell` from Debian (no PDF viewer: `browse open` on a file answers `net::ERR_ABORTED`, turned into a hint to use `download`); every change to the Containerfile raises its label and `IMAGE_VERSION` together
- **Files out of the browser**: only through `fileFromBrowser` (browser.ts): screenshots (PNG, 10 MB, data/tmp) and `browse download` (PDF, 20 MB, data/downloads, chat only, audited as `browse_download`); first bytes and size checked on a no-follow copy in data/browser, name chosen by us
- **Browser per lane**: the chat and each background task get their own browser (a switch restarts the container; a background task does not take it while the chat used it in the last 2 minutes or waits for a hand-off); background runs cannot hand off, download, fill or capture secrets
- **Browser hand-off**: `browse handoff` — screenshot + real host (https only) to the owner; answer captured like a secret (deleted, never stored or shown), typed only if the page is still https on that host, scrubbed from output for 30 min
- **Mail routines**: fire only when the topmost Authentication-Results carries the provider's authserv-id (learned at the first add from the newest inbox mail: ≥3 and ≥80% stamped, one id; KV `mail_authserv:<imap host>`, otherwise add is refused) and passes DMARC (or DKIM/SPF for the From domain; comments and quoted strings in the header are ignored); max 10/day each; the task starts tainted
- **Constrained tasks**: `[PRICE WATCH]` tasks get only web_fetch/browse/price_watch (and may only record their own watch); a result starting `[QUIET]` is not delivered; markers can only narrow a run
- **Recordings**: ≥5 min audio in the main chat is transcribed in the background (one at a time) and handed over as a new `[Meeting recording` message (transcript fenced as untrusted) that taints the run
- **Documents**: python-docx/openpyxl/pypdf/reportlab from apt, python-pptx + typing-extensions hash-pinned (`--no-deps --require-hashes`) in root-owned `/opt/cakeagent-docs`
- **Interrupted update**: `/var/lib/cakeagent/installed` holds the commit that last came up; an update cut off in between starts again from there
- **Update DB snapshot**: `data/.pre-update` copied with the service stopped, restored on rollback
- **Taint rule**: after a run reads outside content (web, mail, calendar, browser, call results, downloads, external MCP including errors and tool descriptions found by ToolSearch, forwarded messages, replies to forwards or mail alerts, Bash commands that fetch from the network), Bash beyond simple reads needs approval (`src/policy.ts`); so does anything that would outlive the run (`ownerOkIfTainted` in approvals.ts): schedule_task and every change to a task, calendar_add, update_settings, install_skill, price watches, call setup, mail rules, and every deletion (schedules, integrations, skills, keys, vault entries, receipts, routines, memory rewrites). Files written by a tainted run are remembered (KV `tainted_files`, last 500): reading or running one taints a later run, and the card shows its content, compared again after the tap. That also counts for a search over a folder that holds one, and for one a script loads without the command naming it (`loadedFiles`: mentioned in the script, or named like a Python module). Such a run writes only in the workspace, `data/downloads` and `data/tmp`. So are workspace files that a shell command of such a run created or changed (`changedSince`; a new folder counts whole). Code that goes to the network by itself taints the run (`runsNetworkCode`: workspace scripts named in the command, inline code, heredocs). Not noticed: network use hidden in a module the script imports or in an installed program, what a command left running in the background writes later, and an old folder moved into the workspace (documented limits). Taint is per run: a later owner-started run in the same session starts clean although its context holds the earlier content (documented limit)
- **Forwarded messages** (`forward_origin`, or sent through an inline bot): stored behind `FORWARD_MARK` in an untrusted fence, never run as a command; the owner's own forwarded messages count as the owner's
- **Untrusted fences**: all outside content goes through `untrustedBlock()` (security.ts), which defuses `[/UNTRUSTED` markers inside the body
- **Mail triage** is a tool-less run on the fast model; output clamped to known uids/labels; parcel and booking fields checked one by one (`parseParcel`, `parseBooking`)
- **Document scan**: constrained run, `Read` only, and only of that file (or no tools for PDF text), fast model then strong; output parsed and sanitised field by field (`parseExtraction`); document text fenced as data
- **Model key relay**: Claude Code gets `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>` and a random per-run token in the provider's credential variable; `src/keyrelay.ts` checks the token, passes on model paths only, swaps in the real key and streams the provider's answer. Tokens die with the run; only `HEAD /api/hello` is answered without one. Without privsep the same uid could still read the orchestrator's environ (hook rules block the obvious reads)
- **Provider switch**: only the owner's tap in `/settings` (never a tool, never on a reached limit, since OpenRouter costs money); the key is captured like a secret and checked at `/api/v1/key` before the switch; without it .env's provider answers; the subscription token never goes to OpenRouter; a restore keeps this server's choice; with a `:free` model the helper jobs use it too (`helperModel`)
- **Vault**: AES-256-GCM, key from `$CREDENTIALS_DIRECTORY/cakeagent-vault` (systemd-creds encrypted when available); addresses, API keys (`secret.<name>`) and website logins (`login.<site>`)
- **Secret capture**: the password for mail, calendar or contacts waits as `<name>_new` until the connect tool has logged in with it (`newPassword`/`keepNewPassword`), so a wrong one never replaces the working one. `ask_secret` arms a per-chat capture; the next main-chat message is intercepted in `handleUpdate` before storage/agent, deleted from Telegram, validated, stored in the vault. Any `/command` ends capture (`/cancel` swallowed, others still run). KV `secret_wait:<chat>` marks an open capture, also across a restart; when one ends by itself (timeout, run over, restart) the owner is told not to send it any more, and messages sent up to then are deleted unread (`sentTooLate`), so a late password never becomes a chat message. `setup.sh secret <name>` is the SSH alternative (.env, root 600)
- **Logins**: `fill_secret` only types `login:<site>` when the page URL is https on that site and the field belongs to the page itself, not to a frame from another site (`ownField`; hand-off answers too). `save_login` (chat only) captures the password of an account the owner already has, with the site and user name on a fixed prompt; such a login (`own`) needs an approval card for every password fill, and page, frame and field are checked again after the tap; `siteOf` refuses shared suffixes such as `co.uk`. `generatePassword`: 20 characters by `crypto.randomInt`, uniform over 64, drawn again as a whole until every kind is present (no fixed positions). `capture_secret` needs an approval card and refuses a value that contains a stored secret; all browser output is scrubbed of stored secret values; no model screenshots of a page where a password or hand-off answer was typed
- **Hidden keys**: `clean()` in browser.ts passes all page text through `hideKeys` (pagekeys.ts); values stay in memory with the website that showed them (address the same before and after reading), until the browser stops. `capture_secret`/`save_2fa` take the number, only on that website. No model screenshot of a page that shows one, or a 2FA code to scan. By shape only: short or unusual keys pass (documented limit)
- **2FA**: `save_2fa` only for logins made by `create_login`, page on that site, approval card; stored in the login as `totp`; `fill_secret login-code:<site>` types the current code. A login with a 2FA key is deleted only after a card
- **`/logins`**: orchestrator only, passwords of `own` logins never shown. The list message is edited, never a new message (no notification); KV `login_shown` hides it after a crash. The owner's texts and quotes go through `scrubSecrets` before anything is stored
- **Browser**: rootless Podman, read-only, `--cap-drop=ALL`, no-new-privileges, host loopback blocked (the LAN is blocked by the egress proxy only, so free text goes after `--` and agent-browser never sees it as a flag such as `--proxy`), Luhn card refusal; `XDG_RUNTIME_DIR=/run/cakeagent` for the service and the image build (`ProtectHome` hides `/run/user`); container limits have no effect in the service (no cgroup delegation), so the unit has `MemoryMax=75%` for bot, agent and browser together, web pages are first to go (Chromium marks its page processes itself) and `OOMPolicy=continue` keeps the bot up; Bash commands naming the `cakeagent-browser` container are denied (by id it stays reachable without privsep; tainted runs ask first)
- **Root jobs**: the agent can only *ask* for one of five fixed jobs via `server_job` (approval card). The orchestrator runs `sudo -n bash /usr/local/lib/cakeagent/setup.sh run-job <name>`, which only does `systemctl start --no-block cakeagent-job@<name>`; the job (root, oneshot) runs a private copy of the helper and writes `/run/cakeagent-jobs/<name>.{json,log}`. The helper's systemctl subcommand refuses all `cakeagent*` units
- **Restore**: approval card; restic restores into `data/.restore` (0700, closed to the agent and excluded from backups); database integrity-checked and vault rows re-encrypted to this server's key before any file moves; drive login, backup settings, Telegram offset and workspace/CLAUDE.md are kept; replaced files go to `data/.pre-restore` (7 days)
- **Privilege split (on by default: the installer runs `setup.sh privsep`)**: `CAKEAGENT_AGENT_USER` → Claude Code spawned via `sudo -u cakeagent-agent` (env names only in argv); data/ closed to it except tmp/downloads. Stops the service and both users' processes first, refuses symlinked top-level dirs, and opens the shared folders as the owner of each file (`share_dir`), never as root on a path the agent could swap. The agent user shares the group `cakeagent`, so the code must not be group-writable: everything setup.sh runs as the service user goes through `as_svc` (umask 022), and `close_code` closes older files. `.env` gets the variable last. If the split cannot be set up, the installer warns and starts without it
- **Signed updates (optional)**: `/etc/cakeagent/allowed_signers` → only SSH-signed `v*` tags are installed. Trust decisions run as root in a root-only bare mirror (`/var/lib/cakeagent/release.git`) fetched from `/etc/cakeagent/upstream` (https only), with system/global config ignored, hooks off, replace refs off and `gpg.ssh.program` pinned; the verified commit reaches the checkout as a bundle, and the helper + unit are taken from the mirror, never from the agent-writable checkout. `update` is still the old script: what a release needs besides its code (packages, users, sudoers, vault key) is done by `setup.sh refresh` of the helper just installed (root only, not in sudoers)
- Prompt-injection regression tests in `tests/injection.test.ts`
- **Hosted MCP servers**: `connect_service` (approval card) → provider sign-in link → owner pastes/shares the loopback address back (captured like a secret) → state + PKCE checked → tokens in the vault (`oauth.<name>`). The orchestrator relays every hosted server (never Claude Code), all requests through `safeFetch` (https, public addresses, pinned DNS; the SDK's `redirect: 'manual'` is honoured, so redirects stay on one origin). A sign-in page on another site than the server needs a second card naming both. A sign-in belongs to its URL: a name already connected elsewhere is refused, and replacing an entry drops its tokens. A server that takes an API key: `connect_service` with `key` (`KeyRef`: only the name of an `mcp_` key goes into `.mcp.json`, the value is read from the vault for each run and sent in `Authorization` or a header named for keys; the card names key and host). Package keys go to `install_tool` as `vault:mcp_<name>` (only `mcp_` keys, never the orchestrator's own), never in plain text; the card shows every setting
- MCP external servers: names may not start with `cakeagent` or contain `__` (their tools would pass as built-in ones); commands npx/node/python/python3/uvx and `podman run` only (no docker; no exec/cp/rm, no host or other-container namespaces); `.mcp.json` symlink refused; dangerous env (`LD_PRELOAD`, `NODE_OPTIONS`, `HOME`, package-manager `NPM_CONFIG_*`/`UV_*`/`PIP_*`/`YARN_*`/`PNPM_*`, `XDG_*`, etc.) and args (`-e`, `-c`, `--privileged`, `-v`, `--mount`, `--env-file`) blocked; registry metadata marked untrusted
