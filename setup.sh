#!/usr/bin/env bash
set -euo pipefail

# For interactive install (curl | bash), redirect stdin from tty
# Skip for non-interactive modes (update, uninstall, install-config, remove-config, certbot, harden-sshd,
# systemctl, apt, apt-get, nft, iptables, ip6tables, ufw, firewall-cmd, fail2ban-client, netfilter-persistent)
if [ "${1:-}" != "update" ] && [ "${1:-}" != "uninstall" ] && [ "${1:-}" != "browser" ] && [ "${1:-}" != "privsep" ] && [ "${1:-}" != "secret" ] && \
   [ "${1:-}" != "job" ] && [ "${1:-}" != "run-job" ] && [ "${1:-}" != "cloudtools" ] && [ "${1:-}" != "voice" ] && \
   [ "${1:-}" != "install-config" ] && [ "${1:-}" != "remove-config" ] && \
   [ "${1:-}" != "certbot" ] && [ "${1:-}" != "harden-sshd" ] && \
   [ "${1:-}" != "systemctl" ] && [ "${1:-}" != "apt" ] && [ "${1:-}" != "apt-get" ] && \
   [ "${1:-}" != "nft" ] && [ "${1:-}" != "iptables" ] && [ "${1:-}" != "ip6tables" ] && \
   [ "${1:-}" != "ufw" ] && [ "${1:-}" != "firewall-cmd" ] && \
   [ "${1:-}" != "fail2ban-client" ] && [ "${1:-}" != "netfilter-persistent" ] && \
   [ ! -t 0 ] && [ -e /dev/tty ] && (: </dev/tty) 2>/dev/null; then
  # Only when a terminal can really be opened (not in services or jobs).
  exec </dev/tty
fi

# CAKEAGENT_HELPER_SELFTEST=1 lets the test suite exercise the argument
# checks without root. It only relaxes this check for non-root callers, who
# cannot do anything privileged anyway (sudoers does not keep the variable).
if [ "$(id -u)" -ne 0 ] && [ "${CAKEAGENT_HELPER_SELFTEST:-}" != "1" ]; then
  echo "This script must run as root (use: sudo bash setup.sh)." >&2
  exit 1
fi

INSTALL_DIR="/opt/cakeagent"
SERVICE_USER="cakeagent"
SERVICE_NAME="cakeagent"
HELPER_DIR="/usr/local/lib/cakeagent"
HELPER="$HELPER_DIR/setup.sh"
AGENT_USER="cakeagent-agent"
# External MCP servers under the privilege split: own user, own home, no sudo
# rights of its own and no access to the checkout or data/.
MCP_USER="cakeagent-mcp"
MCP_HOME="/var/lib/cakeagent-mcp"
BASH_BIN="$(command -v bash || echo /usr/bin/bash)"

# The agent may invoke only these setup.sh subcommands through sudo. In
# particular it may not run `update` or `uninstall`: those mutate the
# installation and are human/root operations.
write_sudoers() {
  local file="/etc/sudoers.d/$SERVICE_NAME" users="$SERVICE_USER" split=""
  # With the privilege split (setup.sh privsep) the agent's shell runs as
  # $AGENT_USER: it gets the same admin helpers, and the orchestrator may
  # start processes as it (dropping privileges, never gaining them).
  if id "$AGENT_USER" &>/dev/null; then
    users="$SERVICE_USER, $AGENT_USER"
    split="$SERVICE_USER ALL=($AGENT_USER) NOPASSWD:SETENV: ALL
Defaults:$AGENT_USER !requiretty
Defaults:$AGENT_USER env_keep += \"DEBIAN_FRONTEND\""
    if id "$MCP_USER" &>/dev/null; then
      split="$split
$SERVICE_USER ALL=($MCP_USER) NOPASSWD:SETENV: ALL
Defaults:$MCP_USER !requiretty"
    fi
  fi
  cat <<SUDOERS > "$file"
# Root jobs start only from the orchestrator (after the owner's card), never
# from the agent's shell under the privilege split.
$SERVICE_USER ALL=(ALL) NOPASSWD: $BASH_BIN $HELPER run-job *
User_Alias CAKEAGENT_USERS = $users
CAKEAGENT_USERS ALL=(ALL) NOPASSWD: \\
  $BASH_BIN $HELPER install-config *, \\
  $BASH_BIN $HELPER remove-config *, \\
  $BASH_BIN $HELPER certbot *, \\
  $BASH_BIN $HELPER harden-sshd, \\
  $BASH_BIN $HELPER systemctl *, \\
  $BASH_BIN $HELPER apt *, \\
  $BASH_BIN $HELPER apt-get *, \\
  $BASH_BIN $HELPER nft *, \\
  $BASH_BIN $HELPER iptables *, \\
  $BASH_BIN $HELPER ip6tables *, \\
  $BASH_BIN $HELPER ufw *, \\
  $BASH_BIN $HELPER firewall-cmd *, \\
  $BASH_BIN $HELPER fail2ban-client *, \\
  $BASH_BIN $HELPER netfilter-persistent *
Defaults:$SERVICE_USER !requiretty
Defaults:$SERVICE_USER env_keep += "DEBIAN_FRONTEND"
$split
SUDOERS
  chmod 440 "$file"
  if ! visudo -cf "$file" >/dev/null 2>&1; then
    echo "   ❌ Sudoers syntax error — removing broken file"
    rm -f "$file"
    return 1
  fi
}

# Vault key for secrets the agent learns later (addresses, logins). Encrypted
# with the machine's credential key when systemd-creds is available, and
# handed to the service only through $CREDENTIALS_DIRECTORY.
ensure_vault() {
  local enc="/etc/credstore.encrypted/cakeagent-vault" plain="/etc/credstore/cakeagent-vault" line=""
  if [ ! -e "$enc" ] && [ ! -e "$plain" ]; then
    if command -v systemd-creds &>/dev/null && mkdir -p /etc/credstore.encrypted && \
       head -c 32 /dev/urandom | systemd-creds encrypt --name=cakeagent-vault - "$enc" 2>/dev/null; then
      chmod 600 "$enc"
    else
      mkdir -p /etc/credstore && chmod 700 /etc/credstore
      ( umask 077; head -c 32 /dev/urandom > "$plain" )
    fi
  fi
  if [ -e "$enc" ]; then line="LoadCredentialEncrypted=cakeagent-vault:$enc"
  else line="LoadCredential=cakeagent-vault:$plain"; fi
  mkdir -p "/etc/systemd/system/${SERVICE_NAME}.service.d"
  printf '[Service]\n%s\n' "$line" > "/etc/systemd/system/${SERVICE_NAME}.service.d/vault.conf"
}

# Install the root-owned helper copy. The repository itself is owned by the
# service user, so pointing sudoers (or the owner) at /opt/cakeagent/setup.sh
# would let a compromised agent edit the helper and then have it run as root.
# Every message that asks for a root step names $HELPER.
install_helper() {
  local src="$1"
  install -d -m 0755 "$HELPER_DIR"
  install -m 0755 -o root -g root "$src" "$HELPER"
  install_job_unit
}

# --- Admin jobs the owner starts from the chat -------------------------------
# /update, "set up the browser" and "turn on the privilege split" need root and
# must outlive a restart of the bot, so they run as their own systemd unit, not
# inside the bot's sandbox. The bot may only *start* a job from a fixed list
# (sudo setup.sh run-job <name>); what a job does is fixed in the root-owned
# helper, and the agent's own shell cannot start jobs (Bash hook).
JOBS="update browser privsep cloudtools voice"
JOB_DIR="/run/cakeagent-jobs"
install_job_unit() {
  cat > /etc/systemd/system/cakeagent-job@.service <<UNIT
[Unit]
Description=CakeAgent admin job (%i)
After=network-online.target

[Service]
Type=oneshot
ExecStart=$BASH_BIN $HELPER job %i
TimeoutStartSec=1800
UNIT
  systemctl daemon-reload 2>/dev/null || true
}
# Exact names only: "update browser" must not pass as a substring.
valid_job() { local j; for j in $JOBS; do [ "${1:-}" = "$j" ] && return 0; done; return 1; }

# apt-get install that also works on a fresh server: a new machine (or an
# image) may have no package lists yet, or stale ones. Retries once after an
# update. Quiet; the exit status tells.
apt_install() {
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$@" >/dev/null 2>&1 && return 0
  apt-get update -q >/dev/null 2>&1 && DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$@" >/dev/null 2>&1
}

# Small tools the bot relies on; installed at setup and refreshed on update.
ensure_packages() {
  local missing=()
  command -v rsvg-convert &>/dev/null || missing+=(librsvg2-bin)
  command -v pdftotext &>/dev/null || missing+=(poppler-utils)
  if [ ${#missing[@]} -gt 0 ]; then
    apt_install "${missing[@]}" || echo "   ⚠️  Could not install: ${missing[*]}"
  fi
  ensure_doc_tools
  # A newer pinned whisper.cpp reaches servers that already have voice.
  if [ -d "$WHISPER_DIR" ]; then ensure_whisper || echo "   ⚠️  Could not update whisper.cpp (voice keeps the old build)"; fi
}

# Documents (Word, Excel, PowerPoint, PDF, PDF forms): distro packages, plus
# python-pptx (not packaged) in a root-owned venv that sees them. The two
# wheels are pinned by hash and installed without dependencies, so pip cannot
# pull anything else. The agent runs $DOCS_VENV/bin/python; it cannot write here.
DOCS_VENV="/opt/cakeagent-docs"
# Python as root never starts in a directory the agent can write (update runs
# from the checkout): -I keeps the current directory off sys.path, cd / too.
ensure_doc_tools() { ( cd / && _ensure_doc_tools ); }
_ensure_doc_tools() {
  local pkgs=(python3-venv python3-docx python3-openpyxl python3-pypdf python3-reportlab python3-lxml python3-pil python3-xlsxwriter)
  local missing=() p
  for p in "${pkgs[@]}"; do dpkg -s "$p" &>/dev/null || missing+=("$p"); done
  if [ ${#missing[@]} -gt 0 ]; then
    apt_install "${missing[@]}" || { echo "   ⚠️  Could not install document tools: ${missing[*]}"; return 0; }
  fi
  if [ ! -x "$DOCS_VENV/bin/python" ] || ! "$DOCS_VENV/bin/python" -I -c 'import pptx, docx, openpyxl, pypdf, reportlab' &>/dev/null; then
    rm -rf "$DOCS_VENV"
    python3 -I -m venv --system-site-packages "$DOCS_VENV" >/dev/null 2>&1 || { echo "   ⚠️  Could not create $DOCS_VENV"; return 0; }
    local req
    req=$(mktemp)
    cat > "$req" <<'REQ'
python-pptx==1.0.2 --hash=sha256:160838e0b8565a8b1f67947675886e9fea18aa5e795db7ae531606d68e785cba
typing-extensions==4.16.0 --hash=sha256:481caa481374e813c1b176ada14e97f1f67a4539ce9cfeb3f350d78d6370c2e8
REQ
    if ! "$DOCS_VENV/bin/python" -I -m pip install -q --disable-pip-version-check --no-cache-dir \
         --no-deps --only-binary :all: --require-hashes -r "$req" >/dev/null 2>&1; then
      echo "   ⚠️  Could not install python-pptx (PowerPoint files will not work)"
    fi
    rm -f "$req"
    chown -R root:root "$DOCS_VENV" && chmod -R go-w "$DOCS_VENV"
  fi
}

# --- Voice: whisper.cpp built from a pinned commit, speech model by sha256 ----
# Root-owned, so neither the agent nor the bot can swap the binary the bot runs.
WHISPER_DIR="/opt/cakeagent-whisper"
WHISPER_TAG="v1.9.6"
WHISPER_COMMIT="96ec4d9823e9d0211944172da35f9f29134af990"
# The models the bot offers (STT_MODELS in src/types.ts), with the sha256
# Hugging Face lists for each file.
whisper_model_sha() {
  case "$1" in
    tiny)           echo be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21 ;;
    base)           echo 60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe ;;
    small)          echo 1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b ;;
    medium)         echo 6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208 ;;
    large-v3-turbo) echo 1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69 ;;
    large-v3)       echo 64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2 ;;
    *) return 1 ;;
  esac
}
ensure_whisper() {
  if [ -x "$WHISPER_DIR/bin/whisper-cli" ] && [ "$(cat "$WHISPER_DIR/COMMIT" 2>/dev/null)" = "$WHISPER_COMMIT" ]; then return 0; fi
  echo "   Building whisper.cpp $WHISPER_TAG (a few minutes)..."
  local src rc=1
  src=$(mktemp -d /root/.cakeagent-whisper.XXXXXX)
  if ( cd "$src" && build_whisper ); then
    install -d -m 0755 -o root -g root "$WHISPER_DIR" "$WHISPER_DIR/bin"
    install -m 0755 -o root -g root "$src/build/bin/whisper-cli" "$WHISPER_DIR/bin/whisper-cli"
    echo "$WHISPER_COMMIT" > "$WHISPER_DIR/COMMIT"
    rc=0
  fi
  rm -rf "$src"
  return $rc
}
# Runs in a fresh root-only folder; ignores any git config but its own.
build_whisper() {
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
  git init -q . || return 1
  if ! git fetch -q --depth 1 https://github.com/ggml-org/whisper.cpp.git "$WHISPER_COMMIT"; then
    echo "❌ Could not download whisper.cpp" >&2; return 1
  fi
  if [ "$(git rev-parse 'FETCH_HEAD^{commit}')" != "$WHISPER_COMMIT" ]; then
    echo "❌ whisper.cpp download is not the expected commit" >&2; return 1
  fi
  git -c advice.detachedHead=false checkout -q FETCH_HEAD || return 1
  # Static: the binary needs no libraries from the build folder.
  cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
    -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF >build.log 2>&1 &&
    cmake --build build --config Release --target whisper-cli -j "$(nproc)" >>build.log 2>&1 && return 0
  tail -n 20 build.log >&2
  echo "❌ Building whisper.cpp failed" >&2
  return 1
}
# The model named in the bot's settings (only names with a pinned hash).
ensure_whisper_model() {
  local m="" sha f tmp settings="$INSTALL_DIR/data/settings.json"
  if [ -f "$settings" ] && [ ! -L "$settings" ]; then
    m=$(grep -o '"voiceSttModel" *: *"[a-z0-9.-]*"' "$settings" | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
  fi
  sha=$(whisper_model_sha "${m:-base}") || { m=base; sha=$(whisper_model_sha base); }
  m=${m:-base}
  f="$WHISPER_DIR/models/ggml-$m.bin"
  if [ -f "$f" ] && echo "$sha  $f" | sha256sum -c --status -; then echo "   Speech model: $m"; return 0; fi
  echo "   Downloading the speech model ($m)..."
  install -d -m 0755 -o root -g root "$WHISPER_DIR/models"
  tmp=$(mktemp "$WHISPER_DIR/models/.download.XXXXXX")
  if ! curl -fsSL --proto '=https' --proto-redir '=https' --max-time 3600 -o "$tmp" \
       "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-$m.bin" \
     || ! echo "$sha  $tmp" | sha256sum -c --status -; then
    rm -f "$tmp"; echo "❌ The speech model did not download or did not match its checksum" >&2; return 1
  fi
  chmod 0644 "$tmp" && mv -f "$tmp" "$f"
  echo "   Speech model: $m"
}

# --- Release mirror ------------------------------------------------------------
# Update trust decisions never touch the service user's checkout: its .git is
# writable by the agent (config, hooks, refs/replace, origin URL), so anything
# git reads there could be forged. Root keeps its own bare mirror, fetched from
# a fixed upstream URL with all user/system config ignored, and takes the files
# it installs as root (helper, unit) from the verified commit in that mirror.
UPSTREAM_FILE="/etc/cakeagent/upstream"   # "https://… [branch]", root-owned
DEFAULT_UPSTREAM="https://github.com/k-it-ai/cakeagent.git"
RELEASE_DIR="/var/lib/cakeagent/release.git"
root_git() {
  env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/nonexistent LANG=C \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 \
    git -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always \
    -c gpg.format=ssh -c "gpg.ssh.program=$(command -v ssh-keygen || echo /usr/bin/ssh-keygen)" \
    --git-dir="$RELEASE_DIR" "$@"
}
# Record where this install came from, once, while the checkout is still ours.
record_upstream() {
  local dir="$1" url branch
  [ -f "$UPSTREAM_FILE" ] && return 0
  url=$(git -C "$dir" -c safe.directory="$dir" remote get-url origin 2>/dev/null || true)
  branch=$(git -C "$dir" -c safe.directory="$dir" symbolic-ref --short -q HEAD 2>/dev/null || true)
  case "$url" in https://*) ;; *) url="$DEFAULT_UPSTREAM" ;; esac
  install -d -m 0755 -o root -g root /etc/cakeagent
  printf '%s %s\n' "$url" "${branch:-main}" > "$UPSTREAM_FILE"
  chown root:root "$UPSTREAM_FILE"; chmod 0644 "$UPSTREAM_FILE"
}

# --- Shared: validate a target path for install-config / remove-config ---
# Writes error to stderr and returns 1 on failure, 0 on success.
validate_config_path() {
  local target="$1"

  # Reject empty, relative, whitespace/control characters, and paths containing
  # traversal components.
  case "$target" in
    ''|*[[:space:]]*) echo "Denied: invalid path" >&2; return 1 ;;
    /*) ;;
    *) echo "Denied: path must be absolute" >&2; return 1 ;;
  esac
  case "$target" in
    *..*|*/./*|*//*) echo "Denied: path traversal or normalization issue in: $target" >&2; return 1 ;;
  esac

  # Hard-deny on the most critical files — even if a prefix allowlists them
  case "$target" in
    /etc/sudoers|/etc/sudoers.d|/etc/sudoers.d/*|\
    /etc/shadow|/etc/shadow-|/etc/gshadow|/etc/gshadow-|\
    /etc/passwd|/etc/passwd-|/etc/group|/etc/group-|\
    /etc/ssh|/etc/ssh/*|\
    /etc/pam.d|/etc/pam.d/*|/etc/security|/etc/security/*|\
    /etc/ld.so.preload|/etc/ld.so.conf|/etc/ld.so.conf.d/*|\
    /etc/profile|/etc/profile.d/*|/etc/bash.bashrc|/etc/environment|\
    /etc/cron.d/*|/etc/cron.daily/*|/etc/cron.hourly/*|/etc/cron.monthly/*|/etc/cron.weekly/*|/etc/crontab|\
    /etc/hosts|/etc/hostname|/etc/resolv.conf|/etc/fstab|/etc/nsswitch.conf|\
    /etc/apt/sources.list|/etc/apt/trusted.gpg*|\
    /etc/systemd/system/cakeagent*|\
    /etc/sysctl.conf)
      echo "Denied: critical file: $target" >&2
      return 1
      ;;
  esac

  # Allowlist of directories where writes are permitted
  case "$target" in
    /etc/nginx/sites-available/*|/etc/nginx/sites-enabled/*|\
    /etc/nginx/conf.d/*|/etc/nginx/snippets/*|/etc/nginx/modules-available/*|\
    /etc/apache2/sites-available/*|/etc/apache2/sites-enabled/*|/etc/apache2/conf-available/*|\
    /etc/caddy/*|\
    /etc/systemd/system/*.service|/etc/systemd/system/*.timer|/etc/systemd/system/*.socket|\
    /etc/systemd/system/*.path|/etc/systemd/system/*.mount|/etc/systemd/system/*.target|\
    /etc/systemd/system/*.conf.d/*.conf|\
    /etc/systemd/resolved.conf.d/*.conf|/etc/systemd/network/*|\
    /etc/letsencrypt/cli.ini|/etc/letsencrypt/renewal-hooks/*/*|\
    /etc/sysctl.d/*.conf|\
    /etc/apt/sources.list.d/*.list|/etc/apt/sources.list.d/*.sources|\
    /etc/apt/preferences.d/*|/etc/apt/keyrings/*|/etc/apt/apt.conf.d/*|\
    /etc/prometheus/*|/etc/grafana/*|/etc/alertmanager/*|\
    /etc/logrotate.d/*|\
    /etc/default/*|\
    /etc/mysql/conf.d/*|/etc/mysql/mariadb.conf.d/*|\
    /etc/postgresql/*/main/conf.d/*|\
    /etc/redis/*.conf|\
    /etc/fail2ban/jail.d/*|/etc/fail2ban/filter.d/*|/etc/fail2ban/action.d/*|\
    /etc/ufw/applications.d/*|\
    /etc/nftables.d/*|/etc/nftables.conf)
      ;;
    *)
      echo "Denied: path not in allowlist: $target" >&2
      echo "Allowed prefixes include: /etc/nginx/, /etc/systemd/system/*.service, /etc/sysctl.d/, /etc/apt/sources.list.d/, /etc/logrotate.d/, etc. See setup.sh validate_config_path." >&2
      return 1
      ;;
  esac

  return 0
}

# --- install-config: write a config file to /etc/ with path validation ---
# Usage:
#   sudo bash setup.sh install-config <target>                  # content from stdin
#   sudo bash setup.sh install-config <target> <source-file>    # copy from source
# The file-input form lets agents avoid embedding nginx-style `{...;...}` in
# shell commands (the bash hook treats those as brace groups). Write the
# content with the Write tool first, then install it. Sources must be in the
# agent-writable data/tmp/ (or the service's private /tmp) so the helper cannot
# copy settings.json, memory, the database, or conversation archives into a
# world-readable /etc file.
if [ "${1:-}" = "install-config" ]; then
  TARGET="${2:-}"
  SOURCE="${3:-}"
  if ! validate_config_path "$TARGET"; then
    exit 1
  fi
  # Reject directory-shaped targets (trailing slash, no filename).
  case "$TARGET" in */) echo "Denied: target must be a file, not a directory: $TARGET" >&2; exit 1 ;; esac
  SOURCE_FD=""
  if [ -n "$SOURCE" ]; then
    case "$SOURCE" in *..*) echo "Denied: path traversal in source: $SOURCE" >&2; exit 1 ;; esac
    if [ ! -f "$SOURCE" ]; then
      echo "Source file not found: $SOURCE" >&2
      exit 1
    fi
    # Open first, then verify the opened descriptor rather than re-reading a
    # path that a same-user process could swap for a symlink to .env. This
    # closes the realpath/read TOCTOU window.
    exec {SOURCE_FD}< "$SOURCE"
    SOURCE_REAL=$(readlink -f "/proc/self/fd/$SOURCE_FD")
    case "$SOURCE_REAL" in
      "$INSTALL_DIR"/data/tmp/*|/tmp/*) ;;
      *) echo "Denied: source resolves outside $INSTALL_DIR/data/tmp/ or /tmp/: $SOURCE_REAL" >&2; exit 1 ;;
    esac
    if [ ! -f "/proc/self/fd/$SOURCE_FD" ]; then
      echo "Denied: source is not a regular file: $SOURCE_REAL" >&2
      exit 1
    fi
  fi
  PARENT="$(dirname "$TARGET")"
  mkdir -p "$PARENT"
  # Validate the resolved target as well: a symlinked parent (for example a
  # sites-enabled symlink pointing at /etc/ssh) must not redirect this write.
  TARGET_REAL="$(readlink -f -- "$TARGET" 2>/dev/null || true)"
  if [ -n "$TARGET_REAL" ] && [ "$TARGET_REAL" != "$TARGET" ]; then
    if ! validate_config_path "$TARGET_REAL"; then
      echo "Denied: target resolves to a disallowed path: $TARGET_REAL" >&2
      exit 1
    fi
  fi
  TMP="$(mktemp "${TARGET}.XXXXXX.tmp")"
  trap 'rm -f "$TMP"' EXIT
  if [ -n "$SOURCE_FD" ]; then
    head -c $((1024 * 1024 + 1)) <&"$SOURCE_FD" > "$TMP"
    exec {SOURCE_FD}<&-
  else
    head -c $((1024 * 1024 + 1)) > "$TMP"
  fi
  if [ "$(wc -c < "$TMP")" -gt $((1024 * 1024)) ]; then
    echo "Denied: config content exceeds the 1 MiB limit" >&2
    exit 1
  fi
  chmod 0644 "$TMP"
  mv "$TMP" "$TARGET"
  trap - EXIT
  echo "Wrote $TARGET ($(wc -c < "$TARGET") bytes)"
  exit 0
fi

# --- remove-config: delete a file in /etc/ with the same path validation ---
# Usage: sudo bash setup.sh remove-config <absolute-path>
if [ "${1:-}" = "remove-config" ]; then
  TARGET="${2:-}"
  if ! validate_config_path "$TARGET"; then
    exit 1
  fi
  if [ ! -e "$TARGET" ]; then
    echo "Not found: $TARGET" >&2
    exit 1
  fi
  if [ ! -f "$TARGET" ]; then
    echo "Denied: only regular files may be removed: $TARGET" >&2
    exit 1
  fi
  TARGET_REAL="$(readlink -f -- "$TARGET" 2>/dev/null || true)"
  if [ -n "$TARGET_REAL" ] && [ "$TARGET_REAL" != "$TARGET" ]; then
    if ! validate_config_path "$TARGET_REAL"; then
      echo "Denied: target resolves to a disallowed path: $TARGET_REAL" >&2
      exit 1
    fi
  fi
  rm -f "$TARGET"
  echo "Removed $TARGET"
  exit 0
fi

# --- certbot: wrap certbot with dangerous flags stripped ---
# Sudoers allows only the root-owned helper's certbot subcommand, inheriting root.
# Hook flags (--pre-hook, --post-hook, --deploy-hook, --renew-hook,
# --manual-auth-hook, --manual-cleanup-hook) are denied because they exec
# arbitrary commands as root. Instead, drop scripts into
# /etc/letsencrypt/renewal-hooks/{pre,deploy,post}/ via install-config —
# that path is allowlisted and atomically written.
# Path-redirection flags (--config, --config-dir, --work-dir, --logs-dir)
# are denied too — they could redirect certbot writes outside /etc/letsencrypt.
if [ "${1:-}" = "certbot" ]; then
  shift
  # Matched by prefix: certbot's parser also accepts abbreviations
  # (--pre-h, --config-d) and joined short options (-nc FILE).
  for arg in "$@"; do
    case "$arg" in
      # Shortest unique prefixes: --dep is --deploy-hook, --po is --post-hook.
      --pre-*|--po*|--dep*|--renew-h*|--manual-a*|--manual-c*)
        echo "Denied: ${arg%%=*} — use /etc/letsencrypt/renewal-hooks/{pre,deploy,post}/ via install-config instead" >&2
        exit 1
        ;;
      --con*|--work*|--logs*|--cert-p*|--key-p*|--chain*|--fullchain*|--csr*|--nginx-*|--apache-*|-c*|-[!-]*c*)
        echo "Denied: ${arg%%=*} — path redirection not allowed (certbot must use default /etc/letsencrypt layout)" >&2
        exit 1
        ;;
    esac
  done
  if ! command -v certbot >/dev/null 2>&1; then
    echo "certbot not installed — run: sudo apt-get install -y certbot python3-certbot-nginx" >&2
    exit 1
  fi
  exec certbot "$@"
fi

# --- harden-sshd: install a known-safe hardening drop-in and reload sshd ---
# Writes /etc/ssh/sshd_config.d/99-cakeagent-hardening.conf with a fixed,
# vetted ruleset (no user input — no foot-gun), validates the combined
# config via `sshd -t`, then reloads sshd. On validation failure, the
# drop-in is reverted to its previous contents (or deleted if new).
#
# Rationale: letting the agent write arbitrary sshd_config.d/*.conf would
# allow directives like Port, ListenAddress, AuthorizedKeysFile,
# PermitRootLogin, or Match blocks to weaken auth or enable lockout. A
# fixed-content helper bounds the blast radius while still letting the
# agent complete a common admin task ("harden SSH") on request.
if [ "${1:-}" = "harden-sshd" ]; then
  DROPIN="/etc/ssh/sshd_config.d/99-cakeagent-hardening.conf"
  BACKUP=""
  if [ -f "$DROPIN" ]; then
    BACKUP="$(mktemp "${DROPIN}.bak.XXXXXX")"
    cp -a "$DROPIN" "$BACKUP"
  fi
  mkdir -p /etc/ssh/sshd_config.d

  # Check for at least one authorized_keys file before disabling password auth.
  # This prevents locking out password-only users. We check all users' home
  # directories and root.
  has_authorized_keys=0
  for homedir in /root /home/*; do
    if [ -f "$homedir/.ssh/authorized_keys" ] && [ -s "$homedir/.ssh/authorized_keys" ]; then
      has_authorized_keys=1
      break
    fi
  done
  # Also check for any user with SSH keys in /etc/ssh/authorized_keys (centralized)
  if [ "$has_authorized_keys" -eq 0 ] && [ -f /etc/ssh/authorized_keys ] && [ -s /etc/ssh/authorized_keys ]; then
    has_authorized_keys=1
  fi
  if [ "$has_authorized_keys" -eq 0 ]; then
    echo "Error: No authorized_keys found for any user. Refusing to disable PasswordAuthentication." >&2
    echo "At least one user must have ~/.ssh/authorized_keys with content before hardening." >&2
    exit 1
  fi

  TMP="$(mktemp "${DROPIN}.XXXXXX.tmp")"
  trap 'rm -f "$TMP"; [ -n "$BACKUP" ] && rm -f "$BACKUP"' EXIT
  cat > "$TMP" <<'HARDENING'
# Managed by CakeAgent (setup.sh harden-sshd). Do not edit manually.
# Disables password auth, root login, agent forwarding, and limits auth attempts.
PermitRootLogin prohibit-password
PasswordAuthentication no
PermitEmptyPasswords no
ChallengeResponseAuthentication no
KbdInteractiveAuthentication no
UsePAM yes
PubkeyAuthentication yes
MaxAuthTries 3
LoginGraceTime 30
ClientAliveInterval 300
ClientAliveCountMax 2
AllowAgentForwarding no
AllowTcpForwarding no
X11Forwarding no
PermitTunnel no
HARDENING
  chmod 0644 "$TMP"
  mv "$TMP" "$DROPIN"
  if ! sshd -t 2>&1; then
    echo "sshd -t failed after installing $DROPIN — reverting" >&2
    if [ -n "$BACKUP" ]; then
      mv "$BACKUP" "$DROPIN"
      BACKUP=""
    else
      rm -f "$DROPIN"
    fi
    trap - EXIT
    exit 1
  fi
  [ -n "$BACKUP" ] && rm -f "$BACKUP"
  trap - EXIT
  # Reload via systemctl — ssh.service ExecReload runs `sshd -t` first on
  # Debian/Ubuntu, so a broken reload won't kill the running daemon.
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  echo "Installed $DROPIN and reloaded sshd"
  exit 0
fi

# --- Browser (human/root only: installs Podman and builds the container) ---
# sudo setup.sh run-job <name> — called by the bot; starts the job unit.
if [ "${1:-}" = "run-job" ]; then
  JOB="${2:-}"
  if [ $# -ne 2 ] || ! valid_job "$JOB"; then echo "Denied: unknown job" >&2; exit 1; fi
  # Runs inside the bot's sandbox (read-only /run): only start the unit.
  if systemctl is-active --quiet "cakeagent-job@$JOB.service"; then echo "already running"; exit 0; fi
  systemctl start --no-block "cakeagent-job@$JOB.service"
  echo "started"
  exit 0
fi

# setup.sh job <name> — run by cakeagent-job@.service as root.
if [ "${1:-}" = "job" ]; then
  JOB="${2:-}"
  if [ $# -ne 2 ] || ! valid_job "$JOB"; then echo "Denied: unknown job" >&2; exit 1; fi
  install -d -m 0755 -o root -g root "$JOB_DIR"
  # Run a private copy: `update` replaces the helper while it runs, and bash
  # reads scripts as it goes.
  COPY=$(mktemp /root/.cakeagent-job.XXXXXX)
  cp "$HELPER" "$COPY"
  printf '{"job":"%s","state":"running","started":%s}\n' "$JOB" "$(date +%s)" > "$JOB_DIR/$JOB.json"
  # Not `RC=$?` on its own line: with set -e a failing job would end this
  # script before the result is written, and the bot would wait in vain.
  RC=0
  "$BASH_BIN" "$COPY" "$JOB" > "$JOB_DIR/$JOB.log" 2>&1 < /dev/null || RC=$?
  rm -f "$COPY"
  chmod 0644 "$JOB_DIR/$JOB.log"
  printf '{"job":"%s","state":"done","rc":%d,"finished":%s}\n' "$JOB" "$RC" "$(date +%s)" > "$JOB_DIR/$JOB.json.tmp"
  mv "$JOB_DIR/$JOB.json.tmp" "$JOB_DIR/$JOB.json"
  exit "$RC"
fi

# --- Cloud tools: rclone (cloud drives) + restic (backup) ---------------------
# Distribution rclone is often too old (iCloud Drive/Photos need 1.69+), so the
# official release is installed, checked against rclone's SHA256SUMS.
if [ "${1:-}" = "cloudtools" ]; then
  echo "🍰 Installing cloud tools..."
  apt_install restic curl
  # `|| true`: with pipefail a missing rclone (127) would end the job here.
  CUR=$(rclone version 2>/dev/null | sed -n 's/^rclone v\([0-9]*\.[0-9]*\).*/\1/p' | head -1 || true)
  if [ -z "$CUR" ] || [ "$(printf '%s\n1.69\n' "$CUR" | sort -V | head -1)" != "1.69" ]; then
    ARCH=$(dpkg --print-architecture)
    case "$ARCH" in amd64|arm64|i386) ;; armhf) ARCH=arm-v7 ;; *) echo "❌ Unsupported architecture $ARCH" >&2; exit 1 ;; esac
    V=$(curl -fsS --proto '=https' --max-time 30 https://downloads.rclone.org/version.txt | awk '{print $2}')
    case "$V" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "❌ Could not read the rclone version" >&2; exit 1 ;; esac
    TMPD=$(mktemp -d)
    DEB="rclone-$V-linux-$ARCH.deb"
    curl -fsS --proto '=https' --max-time 300 -o "$TMPD/$DEB" "https://downloads.rclone.org/$V/$DEB"
    curl -fsS --proto '=https' --max-time 30 -o "$TMPD/SHA256SUMS" "https://downloads.rclone.org/$V/SHA256SUMS"
    if ! (cd "$TMPD" && grep " $DEB\$" SHA256SUMS | sha256sum -c --status -); then
      rm -rf "$TMPD"; echo "❌ rclone download did not match its checksum" >&2; exit 1
    fi
    dpkg -i "$TMPD/$DEB" >/dev/null
    rm -rf "$TMPD"
  fi
  # Holds drive tokens: orchestrator only. Made as the service user: data/ is
  # theirs, and root following a planted data/rclone symlink would hand any
  # directory to them.
  sudo -u "$SERVICE_USER" install -d -m 0700 "$INSTALL_DIR/data/rclone"
  echo "✅ $(rclone version | head -1), $(restic version | cut -d' ' -f1-2)"
  exit 0
fi

# --- Voice: ffmpeg + whisper.cpp + speech model (edge-tts is the bot's own venv)
if [ "${1:-}" = "voice" ]; then
  echo "🍰 Setting up voice..."
  apt_install ffmpeg cmake g++ git curl ca-certificates python3-venv || { echo "❌ Could not install ffmpeg and the build tools" >&2; exit 1; }
  ensure_whisper || exit 1
  ensure_whisper_model || exit 1
  echo "✅ Voice: whisper.cpp $WHISPER_TAG, $(ffmpeg -version | head -1 | cut -d' ' -f1-3)"
  exit 0
fi

if [ "${1:-}" = "browser" ]; then
  echo "🍰 Setting up the isolated browser..."
  apt_install podman uidmap slirp4netns
  if ! grep -q "^${SERVICE_USER}:" /etc/subuid 2>/dev/null; then
    usermod --add-subuids 200000-265535 --add-subgids 200000-265535 "$SERVICE_USER"
  fi
  # Rootless Podman needs a runtime dir for the service user.
  loginctl enable-linger "$SERVICE_USER" 2>/dev/null || true
  RUNTIME_DIR="/run/user/$(id -u "$SERVICE_USER")"
  for _ in 1 2 3 4 5; do [ -d "$RUNTIME_DIR" ] && break; sleep 1; done
  sudo -u "$SERVICE_USER" env XDG_RUNTIME_DIR="$RUNTIME_DIR" HOME="$INSTALL_DIR" \
    podman build -t cakeagent-browser -f "$INSTALL_DIR/container/browser.Containerfile" "$INSTALL_DIR/container"
  # The service sandbox only picks up the new runtime dir at start.
  systemctl restart "$SERVICE_NAME" 2>/dev/null || true
  echo "✅ Browser ready."
  exit 0
fi

# Set KEY="value" in .env as root. The folder belongs to the service user, so
# .env could have been swapped for a link: refuse that, and replace the file
# by rename (never write through a path the service user controls).
set_env_var() {
  local key="$1" value="$2" env="$INSTALL_DIR/.env" tmp rest=""
  if [ -L "$env" ]; then echo "   ❌ $env is a symlink — refusing." >&2; return 1; fi
  if [ -f "$env" ]; then rest=$(grep -v "^${key}=" "$env" || true); fi
  # The folder belongs to the service user, who could swap a temp file for a
  # symlink between writes. So the file is created in one step with O_EXCL
  # (noclobber), already root-owned and 0600 (umask), and never reopened.
  tmp="$INSTALL_DIR/.env.$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  ( umask 077; set -C; { [ -n "$rest" ] && printf '%s\n' "$rest"; printf '%s="%s"\n' "$key" "$value"; } > "$tmp" ) || return 1
  mv -f "$tmp" "$env"
  if [ -L "$env" ] || [ "$(stat -c %u "$env")" != 0 ]; then rm -f "$env"; echo "   ❌ $env was tampered with — removed; run this again." >&2; return 1; fi
}

# --- Store a key from a terminal (instead of sending it in Telegram) ---
# sudo bash setup.sh secret vapi_api_key → asks for the value (hidden), writes
# VAPI_API_KEY to .env and restarts the service.
if [ "${1:-}" = "secret" ]; then
  NAME="${2:-}"
  if ! [[ "$NAME" =~ ^[a-z][a-z0-9_]{1,40}$ ]]; then
    echo "Usage: sudo bash setup.sh secret <name>   (e.g. vapi_api_key, twilio_auth_token, sip_password)" >&2
    exit 1
  fi
  VAR=$(printf '%s' "$NAME" | tr '[:lower:]' '[:upper:]')
  read -rsp "   Value for $NAME (hidden): " VALUE; echo ""
  if [ ${#VALUE} -lt 6 ] || ! [[ "$VALUE" =~ ^[^[:cntrl:]\"\\\$\`[:space:]]*$ ]]; then
    echo "   ❌ Empty, too short, or contains spaces/quotes — nothing stored." >&2
    exit 1
  fi
  set_env_var "$VAR" "$VALUE" || exit 1
  unset VALUE
  systemctl restart "$SERVICE_NAME"
  echo "✅ Stored $VAR and restarted the service."
  exit 0
fi

# The MCP user exists only alongside the privilege split. Idempotent: run by
# `privsep` and by `update`, so installs that had the split before get it too.
ensure_mcp_user() {
  id "$AGENT_USER" &>/dev/null || return 0
  if ! id "$MCP_USER" &>/dev/null; then
    useradd --system --shell /usr/sbin/nologin --home-dir "$MCP_HOME" --no-create-home \
      --user-group "$MCP_USER" || return 1
  fi
  if [ -L "$MCP_HOME" ]; then echo "   ❌ $MCP_HOME is a symlink — refusing." >&2; return 1; fi
  install -d -m 0700 -o "$MCP_USER" -g "$MCP_USER" "$MCP_HOME"
  # Rootless podman (MCP servers run with `podman run`) needs its own ID range.
  if ! grep -q "^${MCP_USER}:" /etc/subuid 2>/dev/null; then
    usermod --add-subuids 300000-365535 --add-subgids 300000-365535 "$MCP_USER" || return 1
  fi
  # Its tokens live in .mcp.json: closed to the agent user (same group).
  local cfg="$INSTALL_DIR/.mcp.json" env_file="$INSTALL_DIR/.env"
  if [ -f "$cfg" ] && [ ! -L "$cfg" ]; then chmod 600 "$cfg"; fi
  if [ -f "$env_file" ] && [ ! -L "$env_file" ] && ! grep -q '^CAKEAGENT_MCP_USER=' "$env_file"; then
    set_env_var CAKEAGENT_MCP_USER "$MCP_USER" || return 1
  fi
}

# --- Privilege split (human/root only) ---
# Claude Code, its shell and external MCP servers run as $AGENT_USER. The
# orchestrator keeps the secrets: .env values live only in its process, and
# data/ is closed to the agent except data/tmp and data/downloads.
if [ "${1:-}" = "privsep" ]; then
  echo "🍰 Enabling the privilege split..."
  command -v setfacl &>/dev/null || apt_install acl
  # Root changes owners/modes inside trees the service user can write. Stop
  # everything running as that user first, and never follow a symlink: a
  # planted link (e.g. workspace -> /etc/sudoers.d) must not get group write.
  systemctl stop "$SERVICE_NAME" 2>/dev/null || true
  # Any failure from here on must not leave the bot stopped: it is the only
  # way the owner hears about the result.
  trap 'systemctl start "$SERVICE_NAME" 2>/dev/null || true' EXIT
  pkill -u "$SERVICE_USER" 2>/dev/null || true
  id "$AGENT_USER" &>/dev/null && { pkill -u "$AGENT_USER" 2>/dev/null || true; }
  for p in "$INSTALL_DIR" "$INSTALL_DIR/data" "$INSTALL_DIR/workspace" "$INSTALL_DIR/data/tmp" \
           "$INSTALL_DIR/data/downloads" "$INSTALL_DIR/agent-home"; do
    if [ -L "$p" ]; then echo "   ❌ $p is a symlink — refusing." >&2; exit 1; fi
  done
  AGENT_HOME="$INSTALL_DIR/agent-home"
  if ! id "$AGENT_USER" &>/dev/null; then
    useradd --system --shell /usr/sbin/nologin --home-dir "$AGENT_HOME" --no-create-home \
      --gid "$SERVICE_USER" "$AGENT_USER"
  fi
  # Shared trees: setgid + default ACL so both users can read what the other
  # writes, whatever the creating process's umask is.
  share_dir() {
    [ -d "$1" ] || install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 2770 "$1"
    find "$1" -xdev ! -type l -exec chgrp -h "$SERVICE_USER" {} + -exec chmod g+rwX {} +
    find "$1" -xdev -type d -exec chmod g+s {} +
    find "$1" -xdev ! -type l -exec setfacl -m "g:$SERVICE_USER:rwX" {} +
    find "$1" -xdev -type d -exec setfacl -m "d:g:$SERVICE_USER:rwX" {} +
  }
  share_dir "$AGENT_HOME"; chown "$AGENT_USER" "$AGENT_HOME"
  share_dir "$INSTALL_DIR/workspace"
  share_dir "$INSTALL_DIR/data/tmp"
  share_dir "$INSTALL_DIR/data/downloads"
  # Code is readable, not writable. data/ is traverse-only; everything in it
  # except the two shared folders is private to the orchestrator.
  chgrp "$SERVICE_USER" "$INSTALL_DIR" "$INSTALL_DIR/data"
  chmod 750 "$INSTALL_DIR"
  chmod 710 "$INSTALL_DIR/data"
  find "$INSTALL_DIR/data" -xdev -mindepth 1 ! -type l ! -path "$INSTALL_DIR/data/tmp*" ! -path "$INSTALL_DIR/data/downloads*" -exec chmod go-rwx {} +
  ENV_FILE="$INSTALL_DIR/.env"
  set_env_var CAKEAGENT_AGENT_USER "$AGENT_USER" || exit 1
  ensure_mcp_user || exit 1
  write_sudoers || exit 1
  trap - EXIT
  systemctl restart "$SERVICE_NAME"
  echo "✅ Privilege split on. Conversations start fresh (memory is kept)."
  echo "   Undo: remove CAKEAGENT_AGENT_USER from $ENV_FILE and restart."
  exit 0
fi

# --- Update (pulls code, builds, tests, restarts, health-checks, rolls back) ---
# Signed releases: if /etc/cakeagent/allowed_signers exists (one line per
# trusted key, e.g. "me@example.com ssh-ed25519 AAAA…"), only the newest v*
# tag with a valid SSH signature from that file is installed. Otherwise the
# tracked branch is followed.
# Copy of the database taken while the service is stopped, right before the
# new version starts; put back if that version does not come up (it may have
# changed the schema). Runs as the service user, so a symlink planted in data/
# gives it nothing it could not already read. Usage: db_snapshot <data dir>.
# >>> dbsnap
db_snapshot() {
  local snap="$1/.pre-update" f
  as_svc rm -rf "$snap" && as_svc install -d -m 0700 "$snap" || return 1
  for f in store.db store.db-wal store.db-shm; do
    [ -e "$1/$f" ] || continue
    as_svc cp --no-dereference --preserve=mode "$1/$f" "$snap/$f" || return 1
  done
  [ -f "$snap/store.db" ]
}
db_restore() {
  local snap="$1/.pre-update" f
  [ -f "$snap/store.db" ] || return 1
  for f in store.db store.db-wal store.db-shm; do
    as_svc rm -f "$1/$f" || return 1
    [ -e "$snap/$f" ] || continue
    as_svc cp --no-dereference --preserve=mode "$snap/$f" "$1/$f" || return 1
  done
}
# <<< dbsnap
ALLOWED_SIGNERS="/etc/cakeagent/allowed_signers"
if [ "${1:-}" = "update" ]; then
  echo "🍰 Updating CakeAgent..."
  cd "$INSTALL_DIR"
  as_svc() { sudo -u "$SERVICE_USER" "$@"; }
  if [ -n "$(as_svc git status --porcelain --untracked-files=no)" ]; then
    echo "   ❌ Working tree has local changes — commit or stash them first." >&2
    exit 1
  fi
  BEFORE=$(as_svc git rev-parse HEAD)
  NODE_DIR=$(dirname "$(command -v node)")
  NODE_BIN=$(command -v node)
  npm_as_svc() { as_svc bash -c "export PATH='$NODE_DIR':\$PATH && $1"; }
  rebuild() { npm_as_svc "npm ci --ignore-scripts --no-fund --no-audit && npm run --silent build"; }
  rollback() {
    echo "   ↩️  Rolling back to ${BEFORE:0:7}"
    as_svc git reset --hard --quiet "$BEFORE"
    rebuild || echo "   ⚠️ Rebuild of the previous version failed — check manually." >&2
  }

  # Pick the target in root's mirror (see root_git), never in the checkout.
  if ! install -d -m 0755 -o root -g root /etc/cakeagent 2>/dev/null || ! touch /etc/cakeagent/.writetest 2>/dev/null; then
    echo "   ❌ Run this as root over SSH: sudo bash $HELPER update" >&2
    exit 1
  fi
  rm -f /etc/cakeagent/.writetest
  [ -f "$UPSTREAM_FILE" ] || printf '%s main\n' "$DEFAULT_UPSTREAM" > "$UPSTREAM_FILE"
  read -r UPSTREAM_URL UPSTREAM_BRANCH _ < "$UPSTREAM_FILE" || true
  case "$UPSTREAM_URL" in
    https://*) ;;
    *) echo "   ❌ $UPSTREAM_FILE must name an https:// repository." >&2; exit 1 ;;
  esac
  case "${UPSTREAM_BRANCH:=main}" in
    *[!A-Za-z0-9._/-]*|-*) echo "   ❌ Invalid branch in $UPSTREAM_FILE." >&2; exit 1 ;;
  esac
  if [ ! -d "$RELEASE_DIR" ]; then
    install -d -m 0700 -o root -g root "$(dirname "$RELEASE_DIR")"
    root_git init --quiet --bare "$RELEASE_DIR"
  fi
  root_git fetch --quiet --force --prune --no-tags "$UPSTREAM_URL" \
    "+refs/heads/$UPSTREAM_BRANCH:refs/heads/upstream" "+refs/tags/v*:refs/tags/v*"
  TARGET="" TARGET_LABEL=""
  if [ -f "$ALLOWED_SIGNERS" ]; then
    for tag in $(root_git tag --list 'v*' --sort=-v:refname); do
      if root_git -c "gpg.ssh.allowedSignersFile=$ALLOWED_SIGNERS" verify-tag -- "$tag" >/dev/null 2>&1; then
        TARGET=$(root_git rev-parse --verify "$tag^{commit}"); TARGET_LABEL="$tag"; break
      fi
    done
    if [ -z "$TARGET" ]; then
      echo "   ❌ No release tag with a trusted signature found." >&2
      exit 1
    fi
  else
    TARGET=$(root_git rev-parse --verify 'refs/heads/upstream^{commit}'); TARGET_LABEL="$UPSTREAM_BRANCH"
  fi
  root_git update-ref refs/cakeagent/target "$TARGET"
  # Hand the verified commit to the checkout as a bundle file, so the service
  # user never opens root's repository and root never opens the checkout.
  BUNDLE=$(mktemp /tmp/cakeagent-release.XXXXXX)
  root_git bundle create --quiet "$BUNDLE" refs/cakeagent/target
  chmod 0644 "$BUNDLE"
  as_svc git fetch --quiet --no-tags "$BUNDLE" refs/cakeagent/target
  rm -f "$BUNDLE"

  CHANGED=0
  if [ "$TARGET" != "$BEFORE" ]; then
    if ! as_svc git merge-base --is-ancestor "$BEFORE" "$TARGET"; then
      echo "   ❌ $TARGET_LABEL is not a fast-forward of the installed version." >&2
      exit 1
    fi
    echo "   → $TARGET_LABEL (${TARGET:0:7})"
    as_svc git merge --ff-only --quiet "$TARGET"
    if ! rebuild; then
      echo "   ❌ Build failed"; rollback; exit 1
    fi
    TEST_LOG=$(mktemp)
    if ! npm_as_svc "npm test" > "$TEST_LOG" 2>&1; then
      # Name the failing tests, so the report in the chat says which.
      grep -E '^not ok' "$TEST_LOG" | head -5 | sed 's/^/   /' || true
      rm -f "$TEST_LOG"
      echo "   ❌ Tests failed"; rollback; exit 1
    fi
    rm -f "$TEST_LOG"
    CHANGED=1
  else
    echo "   No changes."
  fi
  # Refresh the root-owned helper, sudoers, and service file. Skip if /etc is
  # read-only (e.g. invoked from inside the systemd sandbox).
  UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
  PREV_UNIT=""
  if touch /etc/sudoers.d/.writetest 2>/dev/null; then
    rm -f /etc/sudoers.d/.writetest
    # Root-installed files come from the verified commit in root's mirror,
    # not from the agent-writable checkout.
    VERIFIED=$(mktemp -d)
    if ! root_git show "$TARGET:setup.sh" > "$VERIFIED/setup.sh" ||
       ! root_git show "$TARGET:cakeagent.service" > "$VERIFIED/cakeagent.service" ||
       [ ! -s "$VERIFIED/setup.sh" ] || [ ! -s "$VERIFIED/cakeagent.service" ]; then
      rm -rf "$VERIFIED"
      echo "   ❌ Could not read setup.sh / cakeagent.service from the verified release." >&2
      exit 1
    fi
    install_helper "$VERIFIED/setup.sh"
    ensure_packages
    # Kept for a rollback: the old code may not run under the new unit.
    if [ "$CHANGED" = 1 ] && [ -f "$UNIT_FILE" ]; then
      PREV_UNIT=$(mktemp); cp -p "$UNIT_FILE" "$PREV_UNIT"
    fi
    sed -e "s|/opt/cakeagent|${INSTALL_DIR}|g" \
        -e "s|^ExecStart=/usr/bin/node |ExecStart=${NODE_BIN} |" \
        -e "s|User=cakeagent|User=${SERVICE_USER}|g" \
        -e "s|Group=cakeagent|Group=${SERVICE_USER}|g" \
        -e "/\[Service\]/a Environment=PATH=${NODE_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
        "$VERIFIED/cakeagent.service" > "$UNIT_FILE"
    rm -rf "$VERIFIED"
    ensure_mcp_user || echo "   ⚠️ Could not set up the MCP user — external MCP servers keep running as $AGENT_USER." >&2
    write_sudoers || exit 1
    ensure_vault
    systemctl daemon-reload
  fi
  if [ "$CHANGED" = 1 ]; then
    # Restart if we can (SSH context). Inside the systemd sandbox the caller
    # handles the restart.
    HEALTH="$INSTALL_DIR/data/health"
    if systemctl stop "$SERVICE_NAME" 2>/dev/null; then
      SNAP=0
      if db_snapshot "$INSTALL_DIR/data"; then SNAP=1
      else echo "   ⚠️ Could not copy the database — going on without a copy." >&2; fi
      STAMP=$(date +%s)
      ok=0
      # A failed start (e.g. the new unit file) takes the rollback path too.
      if systemctl start "$SERVICE_NAME"; then
        echo "   Waiting for the agent to come up…"
        for _ in $(seq 1 45); do
          sleep 2
          if [ -f "$HEALTH" ] && [ "$(stat -c %Y "$HEALTH")" -ge "$STAMP" ]; then ok=1; break; fi
        done
      fi
      if [ "$ok" = 1 ]; then
        [ -n "$PREV_UNIT" ] && rm -f "$PREV_UNIT"
        echo "✅ Updated to $TARGET_LABEL and running."
      else
        echo "   ❌ The new version did not come up within 90s."
        systemctl stop "$SERVICE_NAME" 2>/dev/null || true
        rollback
        if [ -n "$PREV_UNIT" ]; then
          mv -f "$PREV_UNIT" "$UNIT_FILE"
          systemctl daemon-reload
        fi
        if [ "$SNAP" = 1 ]; then
          if db_restore "$INSTALL_DIR/data"; then echo "   Database put back as it was before the update."
          else echo "   ⚠️ Could not put the database back — copy is in data/.pre-update." >&2; fi
        fi
        systemctl start "$SERVICE_NAME" 2>/dev/null || true
        echo "   Restored ${BEFORE:0:7}. Logs: journalctl -u $SERVICE_NAME -n 100"
        exit 1
      fi
    else
      echo "✅ Updated and built. Restart pending."
    fi
  else
    echo "✅ No changes."
  fi
  exit 0
fi

# --- Uninstall ---
if [ "${1:-}" = "uninstall" ]; then
  echo "🍰 CakeAgent — Uninstall"
  echo ""
  echo "   This will completely remove CakeAgent and revert the system:"
  echo "   - Stop and remove systemd service"
  echo "   - Delete $INSTALL_DIR (code, data, config, everything)"
  echo "   - Delete system user '$SERVICE_USER' and its home"
  echo "   - Remove sudoers entry, root helper, root jobs and the vault key"
  echo "   - Remove the document libraries ($DOCS_VENV)"
  echo "   System packages (ffmpeg, rclone, restic, podman, …) stay installed."
  echo ""
  read -rp "   Type 'yes' to confirm: " CONFIRM
  if [ "$CONFIRM" != "yes" ]; then
    echo "   Cancelled."
    exit 0
  fi

  echo ""

  sudo systemctl stop "$SERVICE_NAME" 'cakeagent-job@*' 2>/dev/null || true
  sudo systemctl disable "$SERVICE_NAME" 2>/dev/null || true
  sudo rm -rf "/etc/systemd/system/${SERVICE_NAME}.service" "/etc/systemd/system/${SERVICE_NAME}.service.d" \
    /etc/systemd/system/cakeagent-job@.service /etc/systemd/system/cakeagent-job@.service.d
  sudo systemctl daemon-reload 2>/dev/null || true
  echo "   ✅ Service and root jobs removed"

  sudo rm -f "/etc/sudoers.d/$SERVICE_NAME"
  sudo rm -rf "$HELPER_DIR" "$JOB_DIR" /etc/cakeagent /var/lib/cakeagent
  sudo rm -f /etc/credstore.encrypted/cakeagent-vault /etc/credstore/cakeagent-vault
  echo "   ✅ Sudoers entry, root helper, update mirror and vault key removed"

  for u in "$MCP_USER" "$AGENT_USER"; do
    if id "$u" &>/dev/null; then
      sudo pkill -u "$u" 2>/dev/null || true
      sudo userdel "$u" 2>/dev/null || true
      echo "   ✅ User '$u' removed"
    fi
  done
  sudo rm -rf "$MCP_HOME" "$DOCS_VENV" "$WHISPER_DIR"
  if id "$SERVICE_USER" &>/dev/null; then
    sudo userdel "$SERVICE_USER" 2>/dev/null || true
    echo "   ✅ User '$SERVICE_USER' removed"
  fi

  sudo rm -rf "$INSTALL_DIR"
  echo "   ✅ $INSTALL_DIR removed"

  echo ""
  echo "🧹 Fully uninstalled."
  exit 0
fi

# --- systemctl: safe service management wrapper ---
# Only allows specific verbs on non-critical units. Blocks stop/restart/disable/mask
# on ssh/sshd/networking and any operation on cakeagent itself.
if [ "${1:-}" = "systemctl" ]; then
  shift
  VERB="${1:-}"
  UNIT="${2:-}"
  if [ $# -gt 2 ]; then
    echo "Denied: systemctl takes one verb and at most one unit" >&2
    exit 1
  fi
  # Unit names only: a path (`systemctl enable /opt/.../x.service`) would load
  # an agent-written unit and run its ExecStart as root.
  if [ -n "$UNIT" ] && ! [[ "$UNIT" =~ ^[A-Za-z0-9][A-Za-z0-9@._:-]{0,127}$ ]]; then
    echo "Denied: invalid unit name: $UNIT" >&2
    exit 1
  fi
  if [ -z "$UNIT" ] && [ "$VERB" != "daemon-reload" ] && [ "$VERB" != "list-units" ] && [ "$VERB" != "list-unit-files" ]; then
    echo "Denied: systemctl $VERB needs a unit name" >&2
    exit 1
  fi

  # Always allow these read-only verbs
  case "$VERB" in
    status|is-active|is-enabled|is-failed|list-units|list-unit-files|daemon-reload)
      if [ -n "$UNIT" ]; then systemctl --no-pager "$VERB" "$UNIT"; else systemctl --no-pager "$VERB"; fi
      exit $?
      ;;
  esac

  # Block all operations on cakeagent unit (no self-management)
  case "$UNIT" in
    cakeagent*|"$SERVICE_NAME"*)
      echo "Denied: operations on cakeagent unit are not allowed" >&2
      exit 1
      ;;
  esac

  # Block destructive verbs on critical units
  case "$VERB" in
    stop|restart|disable|enable|mask|unmask|kill)
      case "$UNIT" in
        ssh|sshd|ssh.service|sshd.service|ssh.socket|sshd.socket|networking|networking.service)
          echo "Denied: $VERB on critical unit $UNIT" >&2
          exit 1
          ;;
      esac
      ;;
  esac

  # Allow other verbs (start, reload, etc.) on non-critical units
  case "$VERB" in
    start|reload|enable|disable|mask|unmask|restart|stop|kill)
      systemctl "$VERB" "$UNIT"
      exit $?
      ;;
    *)
      echo "Denied: unknown systemctl verb: $VERB" >&2
      exit 1
      ;;
  esac
fi

# --- apt: safe package management wrapper ---
# Allows install, update, upgrade, search. Blocks remove/purge of critical packages.
# Every argument must be a plain package name or one of a few harmless flags:
# apt options such as `-o APT::Update::Pre-Invoke::=<cmd>` and local `.deb`
# paths (whose maintainer scripts run as root) would otherwise turn this
# wrapper into a root shell.
apt_pkg_ok() {
  [[ "$1" =~ ^[a-z0-9][a-z0-9+.-]*(:[a-z0-9-]+)?(=[A-Za-z0-9.+:~-]+)?$ ]]
}
apt_critical() {
  case "$1" in
    *cakeagent*|*sshd*|*openssh-server*|*sudo*|*systemd*|*libc6*|*grub*|*kernel*|*linux-image*) return 0 ;;
  esac
  return 1
}
if [ "${1:-}" = "apt" ] || [ "${1:-}" = "apt-get" ]; then
  shift
  VERB="${1:-}"
  [ $# -gt 0 ] && shift
  PKGS=()
  for arg in "$@"; do
    case "$arg" in
      -y|--yes|-q|--quiet|--no-install-recommends|--only-upgrade) continue ;;
      -*) echo "Denied: apt option not allowed: $arg" >&2; exit 1 ;;
    esac
    if [ "$VERB" = "search" ]; then
      [[ "$arg" =~ ^[A-Za-z0-9.+_-]{1,64}$ ]] || { echo "Denied: invalid search term: $arg" >&2; exit 1; }
    elif ! apt_pkg_ok "$arg"; then
      echo "Denied: not a plain package name: $arg" >&2
      exit 1
    fi
    PKGS+=("$arg")
  done
  case "$VERB" in
    update|autoclean)
      [ ${#PKGS[@]} -eq 0 ] || { echo "Denied: apt $VERB takes no arguments" >&2; exit 1; }
      DEBIAN_FRONTEND=noninteractive apt-get "$VERB" -q
      exit $?
      ;;
    list|search|show|policy)
      apt "$VERB" "${PKGS[@]}"
      exit $?
      ;;
    install|upgrade|full-upgrade|dist-upgrade|remove|purge|autoremove)
      for pkg in "${PKGS[@]}"; do
        if apt_critical "$pkg"; then
          echo "Denied: critical package: $pkg" >&2
          exit 1
        fi
      done
      if [ "$VERB" = "install" ] && [ ${#PKGS[@]} -eq 0 ]; then
        echo "Denied: apt install needs at least one package" >&2
        exit 1
      fi
      DEBIAN_FRONTEND=noninteractive apt-get "$VERB" -y "${PKGS[@]}"
      exit $?
      ;;
    *)
      echo "Denied: unknown apt verb: $VERB" >&2
      exit 1
      ;;
  esac
fi

# --- nft: safe nftables wrapper ---
# Allows rule/chain/set add/delete/list. Blocks flush/delete table.
if [ "${1:-}" = "nft" ]; then
  shift
  for arg in "$@"; do
    case "$arg" in
      -f|--file|--file=*|-f*|-I|--includepath|--includepath=*|-I*|-i|--interactive|*include*)
        echo "Denied: nft $arg (loading files is not allowed; add rules one by one or use install-config for /etc/nftables.d/)" >&2
        exit 1
        ;;
    esac
  done
  # nft takes a command as one argument too, several separated by ';', and
  # options before it: look at all of it, not just $1.
  ALL=" $* "
  if [[ "$ALL" =~ [[:space:]\;]flush[[:space:]\;] ]] || [[ "$ALL" =~ [[:space:]\;](delete|destroy)[[:space:]]+table ]]; then
    echo "Denied: nft flush / delete table not allowed (delete single rules, chains or sets instead)" >&2
    exit 1
  fi
  nft "$@"
  exit $?
fi

# 0 when a port spec covers SSH: 22, 22/tcp, 20:30, 21,22, ssh, OpenSSH.
covers_ssh() {
  local spec="${1,,}" p
  case "$spec" in ssh|ssh/*|openssh|openssh/*) return 0 ;; esac
  IFS=',' read -ra ports <<< "${spec%%/*}"
  for p in "${ports[@]}"; do
    if [[ "$p" =~ ^([0-9]{1,5})[:-]([0-9]{1,5})$ ]]; then
      (( 10#${BASH_REMATCH[1]} <= 22 && 22 <= 10#${BASH_REMATCH[2]} )) && return 0
    elif [[ "$p" =~ ^[0-9]{1,5}$ ]]; then
      (( 10#$p == 22 )) && return 0
    fi
  done
  return 1
}

# --- iptables / ip6tables: safe wrapper ---
# Blocks -F/-X/-Z (flush/delete/zero) and -P ACCEPT (default accept policy)
if [ "${1:-}" = "iptables" ] || [ "${1:-}" = "ip6tables" ]; then
  CMD="${1}"
  shift
  ARGS=("$@")
  for i in "${!ARGS[@]}"; do
    arg="${ARGS[$i]}"
    case "$arg" in
      # Joined short options count too: -vF is a flush.
      -[FXZ]*|-[!-]*[FXZ]*|--flush|--delete-chain|--zero)
        echo "Denied: $CMD $arg (flush/delete/zero not allowed)" >&2
        exit 1
        ;;
      # Also abbreviated (--modp=X) and joined (-M/x, -nM/x).
      --modp*|-M*|-[!-]*M*)
        echo "Denied: $CMD $arg (runs a program as root)" >&2
        exit 1
        ;;
      -P|-[!-]*P|--policy)
        if [ "${ARGS[$((i + 2))]:-}" = "ACCEPT" ]; then
          echo "Denied: $CMD -P ... ACCEPT (default accept policy not allowed)" >&2
          exit 1
        fi
        ;;
      --dport|--sport|--dports|--sports|--destination-port|--source-port|--destination-ports|--source-ports)
        if covers_ssh "${ARGS[$((i + 1))]:-}"; then
          echo "Denied: $CMD rule touching port 22" >&2
          exit 1
        fi
        ;;
    esac
  done
  "$CMD" "$@"
  exit $?
fi

# --- ufw: safe wrapper ---
# Allows rule management, status, reload. Blocks reset, disable, default allow, port 22 rules.
if [ "${1:-}" = "ufw" ]; then
  shift
  VERB="${1:-}"
  [ $# -gt 0 ] && shift
  # Handle multi-word verbs first
  case "$VERB ${1:-}" in
    "status verbose"|"status numbered"|"app list"|"app info")
      # Read-only - allow
      ufw "$VERB" "$@"
      exit $?
      ;;
  esac
  case "$VERB" in
    status|show|reload)
      ufw "$VERB" "$@"
      exit $?
      ;;
    enable|disable|reset)
      echo "Denied: ufw $VERB not allowed" >&2
      exit 1
      ;;
    allow|deny|limit|reject|delete|route|insert)
      # Port 22 in any form (22/tcp, 20:30, 21,22, ssh, OpenSSH).
      for arg in "$@"; do
        if covers_ssh "$arg"; then
          echo "Denied: ufw rule on port 22" >&2
          exit 1
        fi
      done
      # "delete 3" could be the SSH rule: name the rule instead.
      if [ "$VERB" = "delete" ] && [[ "${1:-}" =~ ^[0-9]+$ ]]; then
        echo "Denied: ufw delete <number> — delete by rule, e.g. ufw delete allow 80/tcp" >&2
        exit 1
      fi
      ufw "$VERB" "$@"
      exit $?
      ;;
    default)
      if [ "${1:-}" = "allow" ]; then
        echo "Denied: ufw default allow not allowed" >&2
        exit 1
      fi
      ufw "$VERB" "$@"
      exit $?
      ;;
    *)
      echo "Denied: unknown ufw verb: $VERB" >&2
      exit 1
      ;;
  esac
fi

# --- firewall-cmd: safe wrapper ---
# Allows zone/port/service management. Blocks panic-on, removing SSH, changing
# the default zone, interfaces/sources, rich rules and direct rules. Options
# are matched by prefix (the parser takes abbreviations), and a value may be
# joined (--opt=v) or the next argument (--opt v).
if [ "${1:-}" = "firewall-cmd" ]; then
  shift
  ARGS=("$@")
  for i in "${!ARGS[@]}"; do
    arg="${ARGS[$i]}"
    key="${arg%%=*}"
    if [[ "$arg" == *=* ]]; then val="${arg#*=}"; else val="${ARGS[$((i + 1))]:-}"; fi
    deny=0
    case "$key" in
      --panic-on*|--set-def*|--add-int*|--change-i*|--change-z*|--add-sou*|--change-s*|\
      --*rich*|--dir*|--pas*|--*from-f*|--path*|*modprobe*) deny=1 ;;
      --remove-se*) [ "${val,,}" = ssh ] && deny=1 ;;
      --remove-po*) covers_ssh "$val" && deny=1 ;;
    esac
    if [ "$deny" = 1 ]; then echo "Denied: firewall-cmd $arg" >&2; exit 1; fi
  done
  firewall-cmd "$@"
  exit $?
fi

# --- fail2ban-client: safe wrapper ---
# Allows status, set, get, unban <ip>, reload. Blocks stop, unban --all.
if [ "${1:-}" = "fail2ban-client" ]; then
  shift
  VERB="${1:-}"
  [ $# -gt 0 ] && shift
  case "$VERB" in
    stop)
      echo "Denied: fail2ban-client stop not allowed" >&2
      exit 1
      ;;
    unban)
      if [ "${1:-}" = "--all" ]; then
        echo "Denied: fail2ban-client unban --all not allowed" >&2
        exit 1
      fi
      fail2ban-client "$VERB" "$@"
      exit $?
      ;;
    set)
      # Only ban/unban/ignore-list changes. `set <jail> action ... actionban <cmd>`
      # and friends define commands fail2ban later runs as root.
      case "${2:-}" in
        banip|unbanip|addignoreip|delignoreip) ;;
        *) echo "Denied: fail2ban-client set ${2:-} (only banip/unbanip/addignoreip/delignoreip)" >&2; exit 1 ;;
      esac
      if [ $# -ne 3 ] || ! [[ "$3" =~ ^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$ ]] || ! [[ "$1" =~ ^[A-Za-z0-9_-]+$ ]]; then
        echo "Denied: usage: fail2ban-client set <jail> banip|unbanip|addignoreip|delignoreip <ip>" >&2
        exit 1
      fi
      fail2ban-client set "$@"
      exit $?
      ;;
    status|get|reload)
      for arg in "$@"; do
        [[ "$arg" =~ ^[A-Za-z0-9_.:-]+$ ]] || { echo "Denied: invalid argument: $arg" >&2; exit 1; }
      done
      fail2ban-client "$VERB" "$@"
      exit $?
      ;;
    *)
      echo "Denied: unknown fail2ban-client verb: $VERB" >&2
      exit 1
      ;;
  esac
fi

# --- netfilter-persistent: safe wrapper ---
# Allows save, reload. Blocks flush.
if [ "${1:-}" = "netfilter-persistent" ]; then
  shift
  VERB="${1:-}"
  case "$VERB" in
    flush)
      echo "Denied: netfilter-persistent flush not allowed" >&2
      exit 1
      ;;
    save|reload)
      netfilter-persistent "$VERB"
      exit $?
      ;;
    *)
      echo "Denied: unknown netfilter-persistent verb: $VERB" >&2
      exit 1
      ;;
  esac
fi

# --- Install ---

echo "🍰 CakeAgent Setup"
echo "==================="
echo ""

echo "1️⃣  Checking prerequisites..."

if ! command -v node &>/dev/null; then
  echo "   ❌ Node.js 22+ required (better-sqlite3 uses Node 22 APIs). Install: https://nodejs.org"
  exit 1
fi
NODE_VER=$(node -v | sed 's/v//' | cut -d. -f1)
if [ "$NODE_VER" -lt 22 ]; then
  echo "   ❌ Node.js 22+ required (found $(node -v))"
  exit 1
fi
echo "   ✅ Node.js $(node -v)"
# rsvg-convert renders the avatar; pdftotext reads digital PDF invoices exactly.
ensure_packages

echo ""
echo "2️⃣  Creating system user..."

sudo mkdir -p "$INSTALL_DIR"
if id "$SERVICE_USER" &>/dev/null; then
  echo "   ✅ User '$SERVICE_USER' exists"
else
  sudo useradd -r -d "$INSTALL_DIR" -s /usr/sbin/nologin "$SERVICE_USER"
  echo "   ✅ Created user '$SERVICE_USER'"
fi
sudo chown "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"

echo ""
echo "3️⃣  Installing to $INSTALL_DIR..."

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ "$SCRIPT_DIR" != "$INSTALL_DIR" ]; then
  sudo cp -a "$SCRIPT_DIR"/. "$INSTALL_DIR/"
  sudo chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
fi
record_upstream "$SCRIPT_DIR"

echo ""
echo "4️⃣  Installing dependencies..."

NPM_BIN=$(command -v npm)
NODE_DIR=$(dirname "$(command -v node)")

sudo -u "$SERVICE_USER" bash -c "export PATH='$NODE_DIR':\$PATH && cd '$INSTALL_DIR' && '$NPM_BIN' ci --ignore-scripts --no-fund --no-audit 2>&1" | tail -3
echo "   Building..."
sudo -u "$SERVICE_USER" bash -c "export PATH='$NODE_DIR':\$PATH && cd '$INSTALL_DIR' && '$NPM_BIN' run build" || {
  echo "   ❌ Build failed"
  exit 1
}
echo "   ✅ Built"

echo ""
echo "5️⃣  Configuring agent permissions..."

# From the file running now, not the copy the service user owns.
install_helper "$SCRIPT_DIR/setup.sh"
write_sudoers || exit 1
echo "   ✅ Agent can install system packages with a scoped sudo policy"

sudo -u "$SERVICE_USER" mkdir -p "$INSTALL_DIR/data" "$INSTALL_DIR/workspace" "$INSTALL_DIR/credentials"

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""

echo "6️⃣  Telegram bot setup:"
echo ""
echo "   → Create a bot: https://t.me/BotFather (send /newbot)"
echo ""
read -rsp "   Bot token: " BOT_TOKEN
echo ""

if [ -z "$BOT_TOKEN" ]; then
  echo "   ❌ Required"
  exit 1
fi
if ! [[ "$BOT_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]]; then
  echo "   ❌ Invalid bot token format"
  exit 1
fi

echo "   Validating..."
RESULT=$(curl -sf "https://api.telegram.org/bot${BOT_TOKEN}/getMe" 2>/dev/null || echo '{"ok":false}')
if echo "$RESULT" | grep -q '"ok":true'; then
  BOT_NAME=$(echo "$RESULT" | grep -o '"first_name":"[^"]*"' | cut -d'"' -f4)
  echo "   ✅ $BOT_NAME"
else
  echo "   ❌ Invalid token"
  exit 1
fi

echo ""
echo "   → Get your user ID: https://t.me/userinfobot"
echo ""
read -rp "   Your Telegram user ID: " CHAT_ID

if [ -z "$CHAT_ID" ]; then
  echo "   ❌ Required"
  exit 1
fi
if ! [[ "$CHAT_ID" =~ ^[1-9][0-9]*$ ]]; then
  echo "   ❌ That is not a user ID (a positive number; group chats are not supported)"
  exit 1
fi

echo ""
# Reminders, the morning brief, free slots and calendar times all use the
# server's clock: on a VPS that is usually UTC, not the owner's time zone.
CUR_TZ=$(timedatectl show -p Timezone --value 2>/dev/null || echo UTC)
read -rp "   Your time zone [${CUR_TZ}] (e.g. Europe/Berlin): " TZ_IN
TZ_IN="${TZ_IN:-$CUR_TZ}"
if [ "$TZ_IN" != "$CUR_TZ" ]; then
  if [[ "$TZ_IN" =~ ^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$ ]] && [ -f "/usr/share/zoneinfo/$TZ_IN" ] && sudo timedatectl set-timezone "$TZ_IN"; then
    echo "   ✅ $TZ_IN"
  else
    echo "   ⚠️  Unknown time zone — keeping $CUR_TZ. Later: sudo timedatectl set-timezone <Zone> && sudo systemctl restart cakeagent"
  fi
fi

echo ""
echo "7️⃣  Claude access:"
echo ""
echo "   [1] Claude subscription (Pro/Max) — recommended for personal use"
echo "       Uses your plan's limits. Needs: npm install -g @anthropic-ai/claude-code"
echo "       then 'claude setup-token' in another terminal (token starts sk-ant-oat…)."
echo "       Anthropic allows this for ordinary, individual use. Max/Ultra plans also"
echo "       include monthly API credits if you ever want option 2."
echo ""
echo "   [2] Anthropic API key — pay per use (console.anthropic.com/settings/keys)"
echo ""
echo "   [3] OpenRouter key — pay per use, one key for many providers (openrouter.ai/keys)"
echo ""
read -rp "   Choose [1/2/3]: " AUTH_CHOICE

# Values are written double-quoted into a root-owned EnvironmentFile. Refuse
# characters that would end the quoting or be expanded.
env_safe() { [[ "$1" =~ ^[^[:cntrl:]\"\\\$\`]*$ ]]; }

AUTH_LINES=()
case "$AUTH_CHOICE" in
  2)
    read -rsp "   API key: " AUTH_KEY; echo ""
    if ! [[ "$AUTH_KEY" =~ ^sk-ant-[A-Za-z0-9_-]+$ ]]; then echo "   ❌ Expected a key starting with sk-ant-"; exit 1; fi
    echo "   Validating..."
    if curl -sf -o /dev/null -H "x-api-key: ${AUTH_KEY}" -H "anthropic-version: 2023-06-01" https://api.anthropic.com/v1/models; then
      echo "   ✅ Key works"
    else
      echo "   ❌ Anthropic rejected the key"; exit 1
    fi
    AUTH_LINES+=("ANTHROPIC_API_KEY=${AUTH_KEY}")
    ;;
  3)
    read -rsp "   OpenRouter key: " AUTH_KEY; echo ""
    if ! [[ "$AUTH_KEY" =~ ^sk-or-[A-Za-z0-9_-]+$ ]]; then echo "   ❌ Expected a key starting with sk-or-"; exit 1; fi
    echo "   Validating..."
    if curl -sf -o /dev/null -H "Authorization: Bearer ${AUTH_KEY}" https://openrouter.ai/api/v1/key; then
      echo "   ✅ Key works"
    else
      echo "   ❌ OpenRouter rejected the key"; exit 1
    fi
    # Claude Code speaks the Anthropic protocol; OpenRouter serves it at /api.
    AUTH_LINES+=("ANTHROPIC_BASE_URL=https://openrouter.ai/api" "ANTHROPIC_AUTH_TOKEN=${AUTH_KEY}" "ANTHROPIC_API_KEY=")
    ;;
  *)
    read -rsp "   Subscription token: " AUTH_KEY; echo ""
    if [ -z "$AUTH_KEY" ]; then
      echo "   ⚠️  No token given. Add CLAUDE_CODE_OAUTH_TOKEN to $INSTALL_DIR/.env before starting."
    elif ! [[ "$AUTH_KEY" =~ ^sk-ant-oat[A-Za-z0-9_-]+$ ]]; then
      echo "   ❌ Expected a token starting with sk-ant-oat"; exit 1
    else
      AUTH_LINES+=("CLAUDE_CODE_OAUTH_TOKEN=${AUTH_KEY}")
      echo "   ✅ Saved (checked on first message)"
    fi
    ;;
esac

ask_yes() { local a; read -rp "   $1 [y/N]: " a; [[ "$a" =~ ^[Yy] ]]; }
EXTRA_LINES=()

echo ""
echo "8️⃣  Optional features (each can be added later by asking me):"
echo ""

# --- Mail + calendar ---------------------------------------------------------
if ask_yes "Connect your email (read, sort, draft; send only after you approve)?"; then
  read -rp "   Email address: " MAIL_ADDRESS
  DOMAIN="${MAIL_ADDRESS##*@}"
  case "$DOMAIN" in
    gmail.com|googlemail.com) IMAP=imap.gmail.com; SMTP=smtp.gmail.com
      echo "   Gmail: create an app password at myaccount.google.com/apppasswords (needs 2-step verification)." ;;
    icloud.com|me.com|mac.com) IMAP=imap.mail.me.com; SMTP=smtp.mail.me.com
      echo "   iCloud: create an app-specific password at account.apple.com → Sign-In and Security." ;;
    outlook.com|hotmail.com|live.com)
      IMAP=""; SMTP=""
      echo "   Outlook.com no longer allows passwords for IMAP (OAuth only). Skipping;"
      echo "   ask me later to connect Outlook through its MCP integration." ;;
    *) read -rp "   IMAP server (e.g. imap.fastmail.com): " IMAP
       read -rp "   SMTP server (e.g. smtp.fastmail.com): " SMTP ;;
  esac
  if [ -n "$IMAP" ]; then
    read -rsp "   App password: " MAIL_PASSWORD; echo ""
    MAIL_PASSWORD="${MAIL_PASSWORD// /}"
    if env_safe "$MAIL_ADDRESS$IMAP$SMTP$MAIL_PASSWORD" && [[ "$IMAP" =~ ^[A-Za-z0-9.-]+$ ]] && [[ "$SMTP" =~ ^[A-Za-z0-9.-]+$ ]]; then
      EXTRA_LINES+=("MAIL_ADDRESS=${MAIL_ADDRESS}" "MAIL_IMAP_HOST=${IMAP}" "MAIL_SMTP_HOST=${SMTP}" "MAIL_PASSWORD=${MAIL_PASSWORD}")
      # iCloud accepts SMTP only on 587 (STARTTLS); the default is 465.
      [ "$SMTP" = "smtp.mail.me.com" ] && EXTRA_LINES+=("MAIL_SMTP_PORT=587")
      echo "   ✅ Mail saved (tested on start)"
      case "$DOMAIN" in
        icloud.com|me.com|mac.com)
          if ask_yes "Also connect iCloud Calendar with the same app password?"; then
            EXTRA_LINES+=("CALDAV_URL=https://caldav.icloud.com" "CALDAV_USERNAME=${MAIL_ADDRESS}" "CALDAV_PASSWORD=${MAIL_PASSWORD}")
          fi ;;
        gmail.com|googlemail.com)
          echo "   Google Calendar/Drive: ask me later to 'connect Google Calendar' (uses Google's MCP)." ;;
        *)
          if ask_yes "Connect a CalDAV calendar too?"; then
            read -rp "   CalDAV URL: " CALDAV_URL
            if [[ "$CALDAV_URL" =~ ^https://[A-Za-z0-9./_-]+$ ]]; then
              EXTRA_LINES+=("CALDAV_URL=${CALDAV_URL}" "CALDAV_USERNAME=${MAIL_ADDRESS}" "CALDAV_PASSWORD=${MAIL_PASSWORD}")
            else echo "   ⚠️  Not an https URL — skipped"; fi
          fi ;;
      esac
    else
      echo "   ⚠️  Unsupported characters — skipped. Add MAIL_* to .env by hand."
    fi
  fi
fi

# --- Files + backup (rclone / restic) ---------------------------------------
# The sign-in happens in the chat (a link for Google/Dropbox/OneDrive, Apple ID
# + code for iCloud); here we only install the tools.
echo ""
if ask_yes "Connect a cloud drive (Google Drive, iCloud Drive/Photos, Dropbox, OneDrive, Nextcloud) for files and an encrypted nightly backup?"; then
  "$BASH_BIN" "$0" cloudtools || echo "   ⚠️  Could not install the cloud tools — ask me later in the chat."
  EXTRA_LINES+=("WANT_CLOUD=1")
  echo "   ✅ I'll connect it with you in the chat."
fi

# --- Phone calls (Vapi) -----------------------------------------------------
# Nothing to type here: the assistant guides the owner in chat, creates the
# Vapi account with the browser if wanted, and collects keys with ask_secret.
echo ""
WANT_CALLS=""
if ask_yes "Should I be able to make phone calls for you (book appointments, ask opening hours)?"; then
  WANT_CALLS=1
  EXTRA_LINES+=("WANT_CALLS=1")
  echo "   👍 After setup I'll walk you through it in the chat (about 5 minutes)."
  echo "   I ask you before every call and send you the summary afterwards."
fi

echo ""
WANT_BROWSER=""
if [ -n "$WANT_CALLS" ]; then
  echo "   🌐 Installing the isolated web browser too, so I can create accounts for you (Podman, ~600 MB)."
  WANT_BROWSER=1
elif ask_yes "Allow me to use a web browser (isolated Podman container, ~600 MB)?"; then WANT_BROWSER=1; fi

ENV_FILE="$INSTALL_DIR/.env"
{
  echo "TELEGRAM_BOT_TOKEN=${BOT_TOKEN}"
  echo "TELEGRAM_CHAT_ID=${CHAT_ID}"
  for line in "${AUTH_LINES[@]}" "${EXTRA_LINES[@]}"; do
    printf '%s="%s"\n' "${line%%=*}" "${line#*=}"
  done
} | sudo tee "$ENV_FILE" > /dev/null

sudo chown root:root "$ENV_FILE"
sudo chmod 600 "$ENV_FILE"
echo ""
echo "   ✅ Configuration saved"

ensure_vault

echo ""
if [ -n "$WANT_BROWSER" ]; then
  echo "   Building the browser container (a few minutes)..."
  bash "$HELPER" browser || echo "   ⚠️  Browser setup failed — retry later with: sudo bash $HELPER browser"
fi

echo "9️⃣  Starting service..."

NODE_PATH_DIR=$(dirname "$(command -v node)")
NODE_BIN=$(command -v node)
sed -e "s|/opt/cakeagent|${INSTALL_DIR}|g" \
    -e "s|^ExecStart=/usr/bin/node |ExecStart=${NODE_BIN} |" \
    -e "s|User=cakeagent|User=${SERVICE_USER}|g" \
    -e "s|Group=cakeagent|Group=${SERVICE_USER}|g" \
    -e "/\[Service\]/a Environment=PATH=${NODE_PATH_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    "$INSTALL_DIR/cakeagent.service" | sudo tee "/etc/systemd/system/${SERVICE_NAME}.service" > /dev/null

sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE_NAME"
sudo systemctl start "$SERVICE_NAME"

echo "   ✅ Running"

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""
echo "🎉 CakeAgent is running!"
echo ""
echo "   Send a message to your bot on Telegram."
echo "   On first message, it guides you through personalization."
echo ""
echo "   Logs:      sudo journalctl -u $SERVICE_NAME -f"
echo "   Restart:   /restart (via Telegram)"
echo "   Uninstall: sudo bash $HELPER uninstall"
