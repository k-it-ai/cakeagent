#!/usr/bin/env bash
set -euo pipefail

# The install itself (no subcommand) asks questions: under curl | bash they are
# read from the terminal, if one can really be opened (not in services or jobs).
if [ -z "${1:-}" ] && [ ! -t 0 ] && [ -e /dev/tty ] && (: </dev/tty) 2>/dev/null; then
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

# >>> svcfiles
# Run as the service user. umask 022: the distro's default for sudo is often
# 002, which would leave the code writable for the agent user (same group).
as_svc() { sudo -u "$SERVICE_USER" sh -c 'umask 022; exec "$@"' sh "$@"; }

# Under the privilege split the agent user must not be able to change what the
# bot runs. Done as the service user, which owns the files: no root on a path
# it could swap.
close_code() {
  as_svc find "$INSTALL_DIR" -xdev \( -path "$INSTALL_DIR/workspace" -o -path "$INSTALL_DIR/data" -o -path "$INSTALL_DIR/agent-home" \) -prune \
    -o -user "$SERVICE_USER" ! -type l -perm /022 -exec chmod go-w {} +
}

# A tree both users work in: setgid and a default ACL, so each can use what the
# other writes, whatever its umask is. Done by the owner of each file: the agent
# user could swap a path for a link, and root would follow it anywhere. Twice as
# the service user, for its files in folders the agent user has to open first.
share_dir() {
  local u
  [ -d "$1" ] || install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 2770 "$1"
  sudo -u "$(stat -c %U "$1")" setfacl -m "g:$SERVICE_USER:rwX,d:g:$SERVICE_USER:rwX" "$1" || return 1
  for u in "$SERVICE_USER" "$AGENT_USER" "$SERVICE_USER"; do
    sudo -u "$u" find "$1" -xdev -user "$u" ! -type l -exec chgrp -h "$SERVICE_USER" {} + -exec chmod g+rwX {} + \
      -exec setfacl -m "g:$SERVICE_USER:rwX" {} + 2>/dev/null || true
    sudo -u "$u" find "$1" -xdev -user "$u" -type d -exec chmod g+s {} + -exec setfacl -m "d:g:$SERVICE_USER:rwX" {} + 2>/dev/null || true
  done
}
# <<< svcfiles

# The orchestrator may invoke only these setup.sh subcommands through sudo,
# each after the owner's card. Not `update` or `uninstall`: those mutate the
# installation and are human/root operations (or a root job).
write_sudoers() {
  local file="/etc/sudoers.d/$SERVICE_NAME" split=""
  # With the privilege split (setup.sh privsep) the agent's shell runs as
  # $AGENT_USER, which gets no sudo rights at all. The orchestrator may start
  # processes as it (dropping privileges, never gaining them).
  if id "$AGENT_USER" &>/dev/null; then
    split="$SERVICE_USER ALL=($AGENT_USER) NOPASSWD:SETENV: ALL
Defaults:$AGENT_USER !requiretty"
    if id "$MCP_USER" &>/dev/null; then
      split="$split
$SERVICE_USER ALL=($MCP_USER) NOPASSWD:SETENV: ALL
Defaults:$MCP_USER !requiretty"
    fi
  fi
  cat <<SUDOERS > "$file"
$SERVICE_USER ALL=(ALL) NOPASSWD: \\
  $BASH_BIN $HELPER run-job *, \\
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
# Refuse with a reason (to stderr) and stop.
deny() { echo "Denied: $*" >&2; exit 1; }

# The Node.js the service runs with. A root job has a short PATH of its own.
service_node() {
  local n
  n=$(sed -n 's|^ExecStart=\(/[^ ]*\) .*|\1|p' "/etc/systemd/system/$SERVICE_NAME.service" 2>/dev/null | head -1)
  if [ -n "$n" ] && [ -x "$n" ]; then echo "$n"; else command -v node; fi
}

# The service unit for this server: install dir, node binary and user filled in.
render_unit() {  # SRC NODE_BIN NODE_DIR
  sed -e "s|/opt/cakeagent|${INSTALL_DIR}|g" \
      -e "s|^ExecStart=/usr/bin/node |ExecStart=${2} |" \
      -e "s|User=cakeagent|User=${SERVICE_USER}|g" \
      -e "s|Group=cakeagent|Group=${SERVICE_USER}|g" \
      -e "/\[Service\]/a Environment=PATH=${3}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      "$1"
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
  # Not on every minimal image; the bot and this script need them.
  local p; for p in sudo curl git; do command -v "$p" &>/dev/null || missing+=("$p"); done
  if [ ${#missing[@]} -gt 0 ]; then
    apt_install "${missing[@]}" || echo "   ⚠️  Could not install: ${missing[*]}"
  fi
  ensure_doc_tools
  # A newer pinned release reaches servers that already have voice.
  if [ -d "$SPEECH_DIR" ]; then ensure_speech || echo "   ⚠️  Could not update the speech recognition (it keeps the old files)"; fi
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

# --- Speech recognition: TinyASR (English, German, Russian) -------------------
# The author's own WebAssembly build and models from one pinned commit, each
# file by sha256. Root-owned: neither the agent nor the bot can swap them.
SPEECH_DIR="/opt/cakeagent-speech"
SPEECH_COMMIT="b96f6cd1c8d98f86b74098f58cad70a89b64b7c6"
SPEECH_FILES="248e159af2ef58c7fbfa7f6258520de76e2c7c246389df0bbe48373ec403c9d3 web/tinyasr.wasm
4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13 models/silero_vad.onnx.gz
3c5a84e8ef21c8245f07a9fe1f3ea2c0bf1366b2a2db7ecc26668d491ecf8e79 models/tinylid.bin.gz
5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53 models/en-ru-uk.tzf.gz
bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226 models/fr-de.tzf.gz"
ensure_speech() {
  [ "$(cat "$SPEECH_DIR/COMMIT" 2>/dev/null)" = "$SPEECH_COMMIT" ] && return 0
  echo "   Downloading the speech model (70 MB)..."
  local new sha path f
  new=$(mktemp -d "$SPEECH_DIR.XXXXXX") || return 1
  while read -r sha path; do
    f="$new/${path##*/}"
    if ! curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 900 -o "$f" \
         "https://raw.githubusercontent.com/dkaraush/tinyasr/$SPEECH_COMMIT/$path" \
       || ! echo "$sha  $f" | sha256sum -c --status - \
       || { [ "${f%.gz}" != "$f" ] && ! gunzip "$f"; }; then
      rm -rf "$new"; echo "❌ ${path##*/} did not download or did not match its checksum" >&2; return 1
    fi
  done <<< "$SPEECH_FILES"
  echo "$SPEECH_COMMIT" > "$new/COMMIT"
  chmod 0755 "$new" && chmod 0644 "$new"/*
  rm -rf "$SPEECH_DIR" && mv "$new" "$SPEECH_DIR"
}

# --- Swap for small servers -----------------------------------------------------
# With 1 GB of memory a peak (two tasks, a build during an update) needs
# somewhere to go. Only when the server has no swap yet.
SWAP_FILE="/swapfile.cakeagent"
SWAP_LINE="$SWAP_FILE none swap sw 0 0"
needs_swap() {
  awk '/^MemTotal:/ {m=$2} /^SwapTotal:/ {s=$2} END {exit !(m < 2000000 && s == 0)}' /proc/meminfo &&
    [ ! -e "$SWAP_FILE" ] && [ "$(df --output=avail -k / | tail -1)" -gt 5000000 ]
}
add_swap() {
  # dd, not fallocate: some file systems refuse swap on a file with holes.
  if ( umask 077; dd if=/dev/zero of="$SWAP_FILE" bs=1M count=2048 status=none ) &&
     mkswap "$SWAP_FILE" >/dev/null 2>&1 && swapon "$SWAP_FILE" 2>/dev/null; then
    echo "$SWAP_LINE" >> /etc/fstab
    return 0
  fi
  rm -f "$SWAP_FILE"
  return 1
}
remove_swap() {
  [ -e "$SWAP_FILE" ] || return 0
  # Still in use (not enough memory to empty it): leave it working.
  swapoff "$SWAP_FILE" 2>/dev/null || return 1
  sed -i "\\|^$SWAP_FILE |d" /etc/fstab
  rm -f "$SWAP_FILE"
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

# A symlinked parent (for example a sites-enabled link to /etc/ssh) must not
# redirect a write or removal: the resolved path is checked as well.
validate_resolved_target() {
  local real
  real="$(readlink -f -- "$1" 2>/dev/null || true)"
  if [ -n "$real" ] && [ "$real" != "$1" ] && ! validate_config_path "$real"; then
    deny "target resolves to a disallowed path: $real"
  fi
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
# Usage: sudo bash setup.sh install-config <target>   # content from stdin
if [ "${1:-}" = "install-config" ]; then
  TARGET="${2:-}"
  if ! validate_config_path "$TARGET"; then
    exit 1
  fi
  # Reject directory-shaped targets (trailing slash, no filename).
  case "$TARGET" in */) deny "target must be a file, not a directory: $TARGET" ;; esac
  PARENT="$(dirname "$TARGET")"
  mkdir -p "$PARENT"
  # Validate the resolved target as well: a symlinked parent (for example a
  # sites-enabled symlink pointing at /etc/ssh) must not redirect this write.
  validate_resolved_target "$TARGET"
  TMP="$(mktemp "${TARGET}.XXXXXX.tmp")"
  trap 'rm -f "$TMP"' EXIT
  head -c $((1024 * 1024 + 1)) > "$TMP"
  if [ "$(wc -c < "$TMP")" -gt $((1024 * 1024)) ]; then
    deny "config content exceeds the 1 MiB limit"
  fi
  # certbot runs only hooks that are executable.
  case "$TARGET" in /etc/letsencrypt/renewal-hooks/*) chmod 0755 "$TMP" ;; *) chmod 0644 "$TMP" ;; esac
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
  # A link counts too, also one whose file is gone (nginx: sites-enabled).
  if [ ! -e "$TARGET" ] && [ ! -L "$TARGET" ]; then
    echo "Not found: $TARGET" >&2
    exit 1
  fi
  if [ ! -f "$TARGET" ] && [ ! -L "$TARGET" ]; then
    deny "only regular files may be removed: $TARGET"
  fi
  validate_resolved_target "$TARGET"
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
        deny "${arg%%=*} — use /etc/letsencrypt/renewal-hooks/{pre,deploy,post}/ via install-config instead"
        ;;
      --con*|--wo*|--lo*|--cert-p*|--key-p*|--chain*|--fullchain*|--csr*|--nginx-*|--apache-*|-c*|-[!-]*c*)
        deny "${arg%%=*} — path redirection not allowed (certbot must use default /etc/letsencrypt layout)"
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

  mkdir -p /etc/ssh/sshd_config.d
  BACKUP=""
  if [ -f "$DROPIN" ]; then
    BACKUP="$(mktemp "${DROPIN}.bak.XXXXXX")"
    cp -a "$DROPIN" "$BACKUP"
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

# sudo setup.sh run-job <name> — called by the bot; starts the job unit.
if [ "${1:-}" = "run-job" ]; then
  JOB="${2:-}"
  if [ $# -ne 2 ] || ! valid_job "$JOB"; then deny "unknown job"; fi
  # Runs inside the bot's sandbox (read-only /run): only start the unit.
  # A oneshot unit is "activating" for as long as it runs, never "active".
  case "$(systemctl show -p ActiveState --value "cakeagent-job@$JOB.service" 2>/dev/null)" in
    activating|active|reloading) echo "already running"; exit 0 ;;
  esac
  systemctl start --no-block "cakeagent-job@$JOB.service"
  echo "started"
  exit 0
fi

# setup.sh job <name> — run by cakeagent-job@.service as root.
if [ "${1:-}" = "job" ]; then
  JOB="${2:-}"
  if [ $# -ne 2 ] || ! valid_job "$JOB"; then deny "unknown job"; fi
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
  apt_install restic curl || { echo "❌ Could not install restic" >&2; exit 1; }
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

# --- Voice: ffmpeg + speech recognition (edge-tts is the bot's own venv) -------
if [ "${1:-}" = "voice" ]; then
  echo "🍰 Setting up voice..."
  apt_install ffmpeg curl ca-certificates python3-venv || { echo "❌ Could not install ffmpeg" >&2; exit 1; }
  ensure_speech || exit 1
  rm -rf /opt/cakeagent-whisper   # used before TinyASR
  echo "✅ TinyASR (English, German, Russian), $(ffmpeg -version | head -1 | cut -d' ' -f1-3)"
  exit 0
fi

# --- Browser (human/root only: installs Podman and builds the container) ---
if [ "${1:-}" = "browser" ]; then
  echo "🍰 Setting up the isolated browser..."
  cd /   # the service user may not enter the folder this was started from
  apt_install podman uidmap slirp4netns || { echo "❌ Could not install Podman" >&2; exit 1; }
  if ! grep -q "^${SERVICE_USER}:" /etc/subuid 2>/dev/null; then
    usermod --add-subuids 200000-265535 --add-subgids 200000-265535 "$SERVICE_USER"
  fi
  # The same runtime dir as in cakeagent.service: Podman remembers it.
  RUNTIME_DIR="/run/$SERVICE_NAME"
  install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$RUNTIME_DIR"
  sudo -u "$SERVICE_USER" env XDG_RUNTIME_DIR="$RUNTIME_DIR" HOME="$INSTALL_DIR" \
    sh -c 'podman build -t cakeagent-browser -f "$1/browser.Containerfile" "$1" && { podman image prune -f >/dev/null || true; }' sh "$INSTALL_DIR/container"
  # The service looks for the image at start.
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

# --- All website logins as a file for another password app ---
# On your computer: ssh root@SERVER bash /usr/local/lib/cakeagent/setup.sh export-logins > logins.csv
# Only for root and not in sudoers. The key goes to the export on stdin.
if [ "${1:-}" = "export-logins" ]; then
  if [ -t 1 ]; then
    echo "This would print every password on the screen. On your computer, run:" >&2
    echo "  ssh root@SERVER bash $HELPER export-logins > logins.csv" >&2
    exit 1
  fi
  vault_key() {
    if [ -e /etc/credstore.encrypted/cakeagent-vault ]; then systemd-creds decrypt --name=cakeagent-vault /etc/credstore.encrypted/cakeagent-vault -
    else cat /etc/credstore/cakeagent-vault; fi
  }
  # shellcheck disable=SC2016  # $1 and $2 belong to the inner shell
  vault_key | as_svc sh -c 'cd "$1" && exec "$2" dist/src/export.js' sh "$INSTALL_DIR" "$(service_node)" || exit 1
  echo "Import the file into your password app, then delete it: the passwords in it are readable by anyone." >&2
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
  # As the owner: the file sits in a folder the service user can write.
  if [ -f "$cfg" ] && [ ! -L "$cfg" ]; then as_svc chmod 600 "$cfg" || true; fi
  if [ -f "$env_file" ] && [ ! -L "$env_file" ] && ! grep -q '^CAKEAGENT_MCP_USER=' "$env_file"; then
    set_env_var CAKEAGENT_MCP_USER "$MCP_USER" || return 1
  fi
}

# --- Privilege split (run by the installer; again to repair it) ---
# Claude Code and its shell run as $AGENT_USER. The
# orchestrator keeps the secrets: .env values live only in its process, and
# data/ is closed to the agent except data/tmp and data/downloads.
if [ "${1:-}" = "privsep" ]; then
  echo "🍰 Enabling the privilege split..."
  cd /   # the other users may not enter the folder this was started from
  had_chats=""
  [ ! -e "$INSTALL_DIR/data/store.db" ] || had_chats=" Conversations start fresh (memory is kept)."
  command -v setfacl &>/dev/null || apt_install acl
  # Root changes owners/modes inside trees the service user can write. Stop
  # everything running as that user first, and never follow a symlink: a
  # planted link (e.g. workspace -> /etc/sudoers.d) must not get group write.
  systemctl stop "$SERVICE_NAME" 2>/dev/null || true
  # Any failure from here on must not leave the bot stopped: it is the only
  # way the owner hears about the result.
  trap 'systemctl start "$SERVICE_NAME" 2>/dev/null || true' EXIT
  for sig in TERM KILL; do
    pkill -"$sig" -u "$SERVICE_USER" 2>/dev/null || true
    id "$AGENT_USER" &>/dev/null && { pkill -"$sig" -u "$AGENT_USER" 2>/dev/null || true; }
    sleep 1
  done
  for p in "$INSTALL_DIR" "$INSTALL_DIR/data" "$INSTALL_DIR/workspace" "$INSTALL_DIR/data/tmp" \
           "$INSTALL_DIR/data/downloads" "$INSTALL_DIR/agent-home"; do
    if [ -L "$p" ]; then echo "   ❌ $p is a symlink — refusing." >&2; exit 1; fi
  done
  AGENT_HOME="$INSTALL_DIR/agent-home"
  if ! id "$AGENT_USER" &>/dev/null; then
    useradd --system --shell /usr/sbin/nologin --home-dir "$AGENT_HOME" --no-create-home \
      --gid "$SERVICE_USER" "$AGENT_USER"
  fi
  # `podman run` in the agent's shell needs an ID range of its own.
  if ! grep -q "^${AGENT_USER}:" /etc/subuid 2>/dev/null; then
    usermod --add-subuids 400000-465535 --add-subgids 400000-465535 "$AGENT_USER"
  fi
  # Code is readable, not writable. data/ is traverse-only; everything in it
  # except the two shared folders is private to the orchestrator.
  chgrp "$SERVICE_USER" "$INSTALL_DIR" "$INSTALL_DIR/data"
  chmod 750 "$INSTALL_DIR"
  chmod 710 "$INSTALL_DIR/data"
  for p in "$AGENT_HOME" "$INSTALL_DIR/workspace" "$INSTALL_DIR/data/tmp" "$INSTALL_DIR/data/downloads"; do
    share_dir "$p" || { echo "   ❌ Could not share $p (does the disk support ACLs?)" >&2; exit 1; }
  done
  chown -h "$AGENT_USER" "$AGENT_HOME"
  close_code
  find "$INSTALL_DIR/data" -xdev -mindepth 1 ! -type l ! -path "$INSTALL_DIR/data/tmp*" ! -path "$INSTALL_DIR/data/downloads*" -exec chmod go-rwx {} +
  ENV_FILE="$INSTALL_DIR/.env"
  ensure_mcp_user || exit 1
  write_sudoers || exit 1
  # Last: the bot uses the split once this is set, so all of it must be there.
  set_env_var CAKEAGENT_AGENT_USER "$AGENT_USER" || exit 1
  trap - EXIT
  systemctl restart "$SERVICE_NAME"
  echo "✅ Privilege split on.$had_chats"
  echo "   Undo: remove CAKEAGENT_AGENT_USER from $ENV_FILE and restart."
  exit 0
fi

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
# --- Update (pulls code, builds, tests, restarts, health-checks, rolls back) ---
# Signed releases: if /etc/cakeagent/allowed_signers exists (one line per
# trusted key, e.g. "me@example.com ssh-ed25519 AAAA…"), only the newest v*
# tag with a valid SSH signature from that file is installed. Otherwise the
# tracked branch is followed.
ALLOWED_SIGNERS="/etc/cakeagent/allowed_signers"
INSTALLED_FILE="/var/lib/cakeagent/installed"   # the commit that last came up
if [ "${1:-}" = "update" ]; then
  echo "🍰 Updating CakeAgent..."
  cd "$INSTALL_DIR"
  if [ -n "$(as_svc git status --porcelain --untracked-files=no)" ]; then
    echo "   ❌ Working tree has local changes — commit or stash them first." >&2
    exit 1
  fi
  BEFORE=$(as_svc git rev-parse HEAD)
  # An update that was cut off (power, reboot) left the new code unbuilt or
  # untested: start again from the version that last ran.
  DONE=$(cat "$INSTALLED_FILE" 2>/dev/null || true)
  if [[ "$DONE" =~ ^[0-9a-f]{40}$ ]] && [ "$DONE" != "$BEFORE" ] && as_svc git merge-base --is-ancestor "$DONE" "$BEFORE" 2>/dev/null; then
    echo "   The last update did not finish — doing it again."
    BEFORE="$DONE"
  fi
  installed() { if install -d -m 0700 "${INSTALLED_FILE%/*}"; then echo "$1" > "$INSTALLED_FILE" || true; fi; }
  NODE_BIN=$(service_node)
  NODE_DIR=$(dirname "$NODE_BIN")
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
      if [ "$CHANGED" = 1 ]; then rollback; fi
      exit 1
    fi
    install_helper "$VERIFIED/setup.sh"
    if ! "$BASH_BIN" "$HELPER" refresh; then
      rm -rf "$VERIFIED"
      if [ "$CHANGED" = 1 ]; then rollback; fi
      exit 1
    fi
    # Kept for a rollback: the old code may not run under the new unit.
    if [ "$CHANGED" = 1 ] && [ -f "$UNIT_FILE" ]; then
      PREV_UNIT=$(mktemp); cp -p "$UNIT_FILE" "$PREV_UNIT"
    fi
    render_unit "$VERIFIED/cakeagent.service" "$NODE_BIN" "$NODE_DIR" > "$UNIT_FILE"
    rm -rf "$VERIFIED"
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
        installed "$TARGET"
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
      installed "$TARGET"
      echo "✅ Updated and built. Restart pending."
    fi
  else
    installed "$TARGET"
    echo "✅ No changes."
  fi
  exit 0
fi

# --- Refresh: what the release needs besides its code -------------------------
# `update` calls this in the helper it has just installed, so that new packages,
# sudo rules and users come with the release that needs them, not one update
# later (`update` itself is still the old script).
if [ "${1:-}" = "refresh" ]; then
  ensure_packages
  if id "$AGENT_USER" &>/dev/null; then close_code; fi
  ensure_mcp_user || echo "   ⚠️ Could not set up the MCP user — external MCP servers keep running as $AGENT_USER." >&2
  write_sudoers || exit 1
  ensure_vault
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
  echo "   - Remove the document libraries, speech recognition and the swap file it added"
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
  sudo rm -rf "$HELPER_DIR" "$JOB_DIR" "/run/$SERVICE_NAME" /etc/cakeagent /var/lib/cakeagent
  sudo rm -f /etc/credstore.encrypted/cakeagent-vault /etc/credstore/cakeagent-vault
  echo "   ✅ Sudoers entry, root helper, update mirror and vault key removed"

  for u in "$MCP_USER" "$AGENT_USER"; do
    if id "$u" &>/dev/null; then
      sudo pkill -u "$u" 2>/dev/null || true
      sudo userdel "$u" 2>/dev/null || true
      echo "   ✅ User '$u' removed"
    fi
  done
  sudo rm -rf "$MCP_HOME" "$DOCS_VENV" "$SPEECH_DIR" /opt/cakeagent-whisper
  remove_swap || echo "   ⚠️  $SWAP_FILE is in use — after a restart: swapoff $SWAP_FILE, then delete it and its line in /etc/fstab"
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
    deny "systemctl takes one verb and at most one unit"
  fi
  # Unit names only: a path (`systemctl enable /opt/.../x.service`) would load
  # an agent-written unit and run its ExecStart as root.
  if [ -n "$UNIT" ] && ! [[ "$UNIT" =~ ^[A-Za-z0-9][A-Za-z0-9@._:-]{0,127}$ ]]; then
    deny "invalid unit name: $UNIT"
  fi
  if [ -z "$UNIT" ] && [ "$VERB" != "daemon-reload" ] && [ "$VERB" != "list-units" ] && [ "$VERB" != "list-unit-files" ]; then
    deny "systemctl $VERB needs a unit name"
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
      deny "operations on cakeagent unit are not allowed"
      ;;
  esac

  # Block destructive verbs on critical units
  case "$VERB" in
    stop|restart|disable|enable|mask|unmask|kill)
      case "$UNIT" in
        ssh|sshd|ssh.service|sshd.service|ssh.socket|sshd.socket|networking|networking.service|\
        systemd-networkd|systemd-networkd.*|NetworkManager|NetworkManager.service)
          deny "$VERB on critical unit $UNIT"
          ;;
      esac
      ;;
  esac
  case "$VERB ${UNIT%.service}" in
    stop\ nftables|stop\ firewalld|stop\ ufw|stop\ fail2ban|kill\ nftables|kill\ firewalld|kill\ ufw|kill\ fail2ban|\
    disable\ nftables|disable\ firewalld|disable\ ufw|disable\ fail2ban|mask\ nftables|mask\ firewalld|mask\ ufw|mask\ fail2ban)
      deny "$VERB would switch the firewall off: $UNIT"
      ;;
    # Starting one of these shuts the server down or ends every service.
    start\ *.target|restart\ *.target|start\ emergency|start\ rescue|*\ systemd-poweroff|*\ systemd-reboot|*\ systemd-halt|\
    *\ systemd-kexec|*\ systemd-soft-reboot|*\ systemd-suspend|*\ systemd-hibernate|*\ systemd-hybrid-sleep)
      deny "$VERB $UNIT would stop the server or its services"
      ;;
  esac

  # Allow other verbs (start, reload, etc.) on non-critical units
  case "$VERB" in
    start|reload|enable|disable|mask|unmask|restart|stop|kill)
      systemctl "$VERB" "$UNIT"
      exit $?
      ;;
    *)
      deny "unknown systemctl verb: $VERB"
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
# apt takes a name it does not know as a pattern ("sud.") when it has one of
# these characters: only names that exist.
apt_exact() {
  local name="${1%%[:=]*}"
  [[ "$name" == *[.+]* ]] || return 0
  # Not grep -q: it stops reading early, which pipefail counts as a failure.
  apt-cache pkgnames "$name" 2>/dev/null | grep -Fx -- "$name" >/dev/null
}
if [ "${1:-}" = "apt" ] || [ "${1:-}" = "apt-get" ]; then
  shift
  VERB="${1:-}"
  [ $# -gt 0 ] && shift
  PKGS=()
  for arg in "$@"; do
    case "$arg" in
      -y|--yes|-q|--quiet|--no-install-recommends|--only-upgrade) continue ;;
      -*) deny "apt option not allowed: $arg" ;;
    esac
    if [ "$VERB" = "search" ]; then
      [[ "$arg" =~ ^[A-Za-z0-9.+_-]{1,64}$ ]] || deny "invalid search term: $arg"
    elif ! apt_pkg_ok "$arg"; then
      deny "not a plain package name: $arg"
    fi
    PKGS+=("$arg")
  done
  case "$VERB" in
    update|autoclean)
      [ ${#PKGS[@]} -eq 0 ] || deny "apt $VERB takes no arguments"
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
          deny "critical package: $pkg"
        fi
        apt_exact "$pkg" || deny "no package with exactly this name: $pkg"
      done
      if [ "$VERB" = "install" ] && [ ${#PKGS[@]} -eq 0 ]; then
        deny "apt install needs at least one package"
      fi
      DEBIAN_FRONTEND=noninteractive apt-get "$VERB" -y "${PKGS[@]}"
      exit $?
      ;;
    *)
      deny "unknown apt verb: $VERB"
      ;;
  esac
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

# --- nft: safe nftables wrapper ---
# Allows rule/chain/set add/delete/list. Blocks flush/delete table, port 22 rules.
if [ "${1:-}" = "nft" ]; then
  shift
  for arg in "$@"; do
    case "$arg" in
      # Joined (-nf) and abbreviated (--fil=) options too.
      -[fIi]*|-[!-]*[fIi]*|--f*|--inc*|--int*|*include*)
        deny "nft $arg (loading files is not allowed; add rules one by one or use install-config for /etc/nftables.d/)"
        ;;
    esac
  done
  # nft takes a command as one argument too, several separated by ';', and
  # options before it: look at all of it, not just $1.
  ALL=" $* "
  if [[ "$ALL" =~ [[:space:]\;]flush[[:space:]\;] ]] || [[ "$ALL" =~ [[:space:]\;](delete|destroy)[[:space:]]+table ]]; then
    deny "nft flush / delete table not allowed (delete single rules, chains or sets instead)"
  fi
  # Every value after the first port match: 22, 20-30, { 22, 80 }, ssh.
  if [[ "${ALL,,}" =~ (dport|sport|proto-dst|proto-src)(.*) ]]; then
    PORTS=$(sed -E 's/[[:space:]]*-[[:space:]]*/-/g' <<< "${BASH_REMATCH[2]}")
    if [[ "$PORTS" =~ [\<\>]|[[:space:]](lt|gt|le|ge)[[:space:]]|[[:space:],\{]0[0-9x] ]]; then
      deny "nft port comparison or hex/octal port (write plain ports or a range such as 8000-8010)"
    fi
    read -ra PORTS <<< "${PORTS//[^a-z0-9\/-]/ }"
    for p in "${PORTS[@]}"; do
      if covers_ssh "$p"; then deny "nft rule touching port 22"; fi
    done
  fi
  nft "$@"
  exit $?
fi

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
      -[FXZ]*|-[!-]*[FXZ]*|--fl*|--delete-c*|--ze*)
        deny "$CMD $arg (flush/delete/zero not allowed)"
        ;;
      # Also abbreviated (--modp=X) and joined (-M/x, -nM/x).
      --modp*|-M*|-[!-]*M*)
        deny "$CMD $arg (runs a program as root)"
        ;;
      # -P INPUT, -PINPUT, -vP, --pol, --policy=INPUT.
      -P*|-[vnxfwW46]*P*|--pol*)
        if [[ " $* " == *" ACCEPT "* ]]; then
          deny "$CMD -P ... ACCEPT (default accept policy not allowed)"
        fi
        ;;
      # The parser also takes --dport=22 and abbreviations (--dpor 22).
      --dp*|--sp*|--por*|--destination-p*|--source-p*)
        if [[ "$arg" == *=* ]]; then val="${arg#*=}"; else val="${ARGS[$((i + 1))]:-}"; fi
        if covers_ssh "$val"; then
          deny "$CMD rule touching port 22"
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
      deny "ufw $VERB not allowed"
      ;;
    allow|deny|limit|reject|delete|route|insert)
      # Port 22 in any form (22/tcp, 20:30, 21,22, ssh, OpenSSH).
      for arg in "$@"; do
        if covers_ssh "$arg"; then
          deny "ufw rule on port 22"
        fi
      done
      # "delete 3" could be the SSH rule: name the rule instead.
      if [ "$VERB" = "delete" ] && [[ "${1:-}" =~ ^[0-9]+$ ]]; then
        deny "ufw delete <number> — delete by rule, e.g. ufw delete allow 80/tcp"
      fi
      ufw "$VERB" "$@"
      exit $?
      ;;
    default)
      if [ "${1:-}" = "allow" ]; then
        deny "ufw default allow not allowed"
      fi
      ufw "$VERB" "$@"
      exit $?
      ;;
    *)
      deny "unknown ufw verb: $VERB"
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
    case "$key" in
      --panic-on*|--set-def*|--add-int*|--change-i*|--change-z*|--add-sou*|--change-s*|\
      --*rich*|--dir*|--pas*|--*from-f*|--path*|*modprobe*) deny "firewall-cmd $arg" ;;
      --remove-se*) [ "${val,,}" = ssh ] && deny "firewall-cmd $arg" ;;
      --remove-po*) covers_ssh "$val" && deny "firewall-cmd $arg" ;;
    esac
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
      deny "fail2ban-client stop not allowed"
      ;;
    unban)
      if [ "${1:-}" = "--all" ]; then
        deny "fail2ban-client unban --all not allowed"
      fi
      fail2ban-client "$VERB" "$@"
      exit $?
      ;;
    set)
      # Only ban/unban/ignore-list changes. `set <jail> action ... actionban <cmd>`
      # and friends define commands fail2ban later runs as root.
      case "${2:-}" in
        banip|unbanip|addignoreip|delignoreip) ;;
        *) deny "fail2ban-client set ${2:-} (only banip/unbanip/addignoreip/delignoreip)" ;;
      esac
      if [ $# -ne 3 ] || ! [[ "$3" =~ ^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$ ]] || ! [[ "$1" =~ ^[A-Za-z0-9_-]+$ ]]; then
        deny "usage: fail2ban-client set <jail> banip|unbanip|addignoreip|delignoreip <ip>"
      fi
      fail2ban-client set "$@"
      exit $?
      ;;
    status|get|reload)
      for arg in "$@"; do
        [[ "$arg" =~ ^[A-Za-z0-9_.:-]+$ ]] || deny "invalid argument: $arg"
      done
      fail2ban-client "$VERB" "$@"
      exit $?
      ;;
    *)
      deny "unknown fail2ban-client verb: $VERB"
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
      deny "netfilter-persistent flush not allowed"
      ;;
    save|reload)
      netfilter-persistent "$VERB"
      exit $?
      ;;
    *)
      deny "unknown netfilter-persistent verb: $VERB"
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
if needs_swap; then
  read -rp "   This server has little memory. Add 2 GB of swap (recommended)? [Y/n]: " a
  if ! [[ "$a" =~ ^[Nn] ]]; then
    if add_swap; then echo "   ✅ Swap added"; else echo "   ⚠️  No swap possible here (some hosts do not allow it) — it works without, a little tighter."; fi
  fi
fi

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

as_svc bash -c "export PATH='$NODE_DIR':\$PATH && cd '$INSTALL_DIR' && '$NPM_BIN' ci --ignore-scripts --no-fund --no-audit 2>&1" | tail -3
echo "   Building..."
as_svc bash -c "export PATH='$NODE_DIR':\$PATH && cd '$INSTALL_DIR' && '$NPM_BIN' run build" || {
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
# Keys go to curl on its stdin: its arguments are visible to every user.
RESULT=$(curl -sf -K - <<< "url = \"https://api.telegram.org/bot${BOT_TOKEN}/getMe\"" 2>/dev/null || echo '{"ok":false}')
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

# Values are written double-quoted into a root-owned EnvironmentFile. The key
# patterns below let through no character that would end the quoting.

AUTH_LINES=()
case "$AUTH_CHOICE" in
  2)
    read -rsp "   API key: " AUTH_KEY; echo ""
    if ! [[ "$AUTH_KEY" =~ ^sk-ant-[A-Za-z0-9_-]+$ ]]; then echo "   ❌ Expected a key starting with sk-ant-"; exit 1; fi
    echo "   Validating..."
    if curl -sf -o /dev/null -K - -H "anthropic-version: 2023-06-01" https://api.anthropic.com/v1/models <<< "header = \"x-api-key: ${AUTH_KEY}\""; then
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
    if curl -sf -o /dev/null -K - https://openrouter.ai/api/v1/key <<< "header = \"Authorization: Bearer ${AUTH_KEY}\""; then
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
echo "8️⃣  Optional features (each can be added later by asking me)."
echo "   Mail and calendar: just say \"connect my mail\" in the chat."
echo ""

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
  echo "   🌐 Installing the isolated web browser too, so I can create accounts for you (Podman, ~800 MB)."
  WANT_BROWSER=1
elif ask_yes "Allow me to use a web browser (isolated Podman container, ~800 MB)?"; then WANT_BROWSER=1; fi

ENV_FILE="$INSTALL_DIR/.env"
{
  echo "TELEGRAM_BOT_TOKEN=${BOT_TOKEN}"
  echo "TELEGRAM_CHAT_ID=${CHAT_ID}"
  for line in "${AUTH_LINES[@]}" "${EXTRA_LINES[@]}"; do
    printf '%s="%s"\n' "${line%%=*}" "${line#*=}"
  done
  # Private from the first byte, and never through a link left in this folder.
} | ( umask 077; rm -f "$ENV_FILE"; set -C; cat > "$ENV_FILE" )
echo ""
echo "   ✅ Configuration saved"

ensure_vault

echo ""
if [ -n "$WANT_BROWSER" ]; then
  echo "   Building the browser container (a few minutes)..."
  bash "$HELPER" browser || echo "   ⚠️  Browser setup failed — retry later with: sudo bash $HELPER browser"
fi

echo "9️⃣  Starting service..."

NODE_BIN=$(command -v node)
render_unit "$INSTALL_DIR/cakeagent.service" "$NODE_BIN" "$NODE_DIR" | sudo tee "/etc/systemd/system/${SERVICE_NAME}.service" > /dev/null

sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE_NAME"
# The agent's shell runs as its own, weaker user from the first start on
# (this starts the service).
if ! "$BASH_BIN" "$HELPER" privsep; then
  # Never quietly weaker than promised: say so, and how to repair it.
  echo "   ⚠️  The privilege split could not be set up: the agent's shell can read the bot's keys." >&2
  echo "      Fix the error above, then run: sudo bash $HELPER privsep" >&2
  sudo systemctl start "$SERVICE_NAME"
fi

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
