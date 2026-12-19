#!/usr/bin/env bash
# Libera — install it on a Linux server of your own (Ubuntu 22.04+ or Debian 12+), as root.
#
#   curl -fsSLO https://raw.githubusercontent.com/ilbeypoy/libera/main/install.sh   # read it before you run it
#   sudo bash install.sh
#
# What it does, in order (it asks before it starts):
#   1. installs what is missing: git, curl, Node.js 22 (from nodejs.org, checksum checked), pnpm, Docker,
#      the PostgreSQL client;
#   2. makes a system user `libera` and puts the code in /opt/libera;
#   3. starts PostgreSQL in Docker with a random password (or uses yours: --database-url);
#   4. writes /opt/libera/.env (readable by `libera` only), installs, builds, and builds the code sandbox;
#   5. runs it as the systemd service `libera`, listening on 127.0.0.1 only;
#   6. installs the `libera` command (status, doctor, logs, passwords, online/local, port, update, backups).
# At the end it prints the setup code the first account is made with.
#
# Options
#   --dir PATH            where it goes (default /opt/libera)
#   --repo URL            the git repository (default https://github.com/ilbeypoy/libera.git)
#   --ref NAME            branch or tag (default main)
#   --source PATH         install from a copy on this machine instead of cloning
#   --database-url URL    an existing PostgreSQL 16 database instead of a new one in Docker
#   --port N              the port it listens on, on 127.0.0.1 (default 8787)
#   --no-sandbox          do not build the code sandbox (agents then cannot run code)
#   --yes                 do not ask
#
# Libera is a hobby project, not audited for security: read SECURITY.md and DISCLAIMER.md first, and try it on a
# machine of its own before you connect real accounts.
set -Eeuo pipefail

DIR=/opt/libera
REPO=https://github.com/ilbeypoy/libera.git
REF=main
SOURCE=
DATABASE_URL=
PORT=8787
SANDBOX=1
YES=0
SVC=libera
APP_USER=libera
NODE_MAJOR=22
PNPM_VERSION=12
LOG=/var/log/libera-install.log

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR=${2:?}; shift 2 ;;
    --repo) REPO=${2:?}; shift 2 ;;
    --ref) REF=${2:?}; shift 2 ;;
    --source) SOURCE=${2:?}; shift 2 ;;
    --database-url) DATABASE_URL=${2:?}; shift 2 ;;
    --port) PORT=${2:?}; shift 2 ;;
    --no-sandbox) SANDBOX=0; shift ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

bold=$'\e[1m'; red=$'\e[31m'; green=$'\e[32m'; yellow=$'\e[33m'; off=$'\e[0m'
[ -t 1 ] || { bold=; red=; green=; yellow=; off=; }
step() { printf '\n%s==> %s%s\n' "$bold" "$*" "$off"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\n%sThe installation stopped: %s%s\n    The full log is in %s\n' "$red" "$*" "$off" "$LOG" >&2; exit 1; }
trap 'die "a command failed (line $LINENO) — see the log"' ERR

[ "$(id -u)" -eq 0 ] || { echo "Run it as root: sudo bash $0 $*" >&2; exit 1; }
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || die "--port must be a number from 1024 to 65535"
mkdir -p "$(dirname "$LOG")"; : > "$LOG"; chmod 600 "$LOG"
exec > >(tee -a "$LOG") 2>&1

# ── what this machine is ───────────────────────────────────────────────
. /etc/os-release
case "${ID:-}" in
  ubuntu) [ "${VERSION_ID%%.*}" -ge 22 ] || die "Ubuntu 22.04 or newer is needed (this is $PRETTY_NAME)" ;;
  debian) [ "${VERSION_ID%%.*}" -ge 12 ] || die "Debian 12 or newer is needed (this is $PRETTY_NAME)" ;;
  *) die "this script knows Ubuntu and Debian; this is ${PRETTY_NAME:-unknown}. See README → Install for a manual setup." ;;
esac
case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) die "unsupported processor: $(uname -m)" ;; esac
if [ -f "$DIR/.libera-install" ]; then die "Libera is already installed in $DIR — use: libera update"; fi
if [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then die "$DIR exists and is not empty — choose another with --dir"; fi
if grep -q LISTEN <<<"$(ss -ltn "sport = :$PORT" 2>/dev/null)"; then die "port $PORT is already in use — choose another with --port"; fi

cat <<EOF

${bold}Libera — installation${off}
  System:     $PRETTY_NAME ($(uname -m))
  Into:       $DIR, run by the system user '$APP_USER', as the service '$SVC'
  Code:       ${SOURCE:-$REPO ($REF)}
  Database:   $([ -n "$DATABASE_URL" ] && echo "the one you gave (--database-url)" || echo "a new PostgreSQL 16 in Docker, on 127.0.0.1, with a random password")
  Listens on: 127.0.0.1:$PORT (this machine only — 'libera online <domain>' puts it on the internet later)
  Sandbox:    $([ "$SANDBOX" = 1 ] && echo "built (agents run code in isolated containers)" || echo "not built")
  Installs what is missing: git, curl, Node.js $NODE_MAJOR, pnpm, Docker, the PostgreSQL client.

  ${yellow}Libera is a hobby project, not audited for security. The user '$APP_USER' is put in the
  'docker' group to run the code sandbox — that is as much as root on this machine.
  Try it on a machine of its own before you connect real accounts.${off}
EOF
if [ "$YES" != 1 ]; then
  read -r -p "Go ahead? [y/N] " answer </dev/tty
  [[ "$answer" =~ ^[yY] ]] || { echo "Nothing was changed."; exit 0; }
fi

# ── 1. what is missing ─────────────────────────────────────────────────
step "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
need=(ca-certificates curl git xz-utils openssl postgresql-client rsync iproute2)
# Docker runs the code sandbox and the new database: with neither, it is not needed
NEED_DOCKER=1
[ "$SANDBOX" = 0 ] && [ -n "$DATABASE_URL" ] && NEED_DOCKER=0
[ "$NEED_DOCKER" = 1 ] && ! command -v docker >/dev/null 2>&1 && need+=(docker.io)
apt-get install -y -qq "${need[@]}" >/dev/null
if [ "$NEED_DOCKER" = 1 ]; then
  systemctl enable --now docker >/dev/null 2>&1 || true
  docker info >/dev/null 2>&1 || die "Docker does not answer (systemctl status docker)"
fi
note "done: ${need[*]}"

step "Node.js $NODE_MAJOR"
have_major=$( (node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || echo 0)
if [ "$have_major" -ge 20 ]; then
  note "already here: $(node -v)"
else
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  tmp=$(mktemp -d)
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file=$(grep -oE "node-v[0-9.]+-linux-$ARCH\.tar\.xz" "$tmp/SHASUMS256.txt" | head -1)
  [ -n "$file" ] || die "no Node.js $NODE_MAJOR build for linux-$ARCH on nodejs.org"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c - >/dev/null) || die "the Node.js download did not match its checksum"
  rm -rf /usr/local/lib/nodejs && mkdir -p /usr/local/lib/nodejs
  tar -xJf "$tmp/$file" -C /usr/local/lib/nodejs --strip-components=1
  for b in node npm npx; do ln -sf "/usr/local/lib/nodejs/bin/$b" "/usr/local/bin/$b"; done
  rm -rf "$tmp"
  note "installed $(node -v) (checksum checked)"
fi
if ! command -v pnpm >/dev/null 2>&1; then
  npm install -g "pnpm@$PNPM_VERSION" >/dev/null 2>&1
  ln -sf "$(npm prefix -g)/bin/pnpm" /usr/local/bin/pnpm 2>/dev/null || true
fi
note "pnpm $(pnpm -v)"

# ── 2. the user and the code ───────────────────────────────────────────
step "User '$APP_USER' and the code in $DIR"
if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "/var/lib/$APP_USER" --shell /usr/sbin/nologin "$APP_USER"
fi
[ "$SANDBOX" = 1 ] && usermod -aG docker "$APP_USER"
mkdir -p "$DIR"
if [ -n "$SOURCE" ]; then
  [ -f "$SOURCE/package.json" ] || die "--source $SOURCE does not look like Libera (no package.json)"
  rsync -a --exclude node_modules --exclude dist --exclude data --exclude .env "$SOURCE"/ "$DIR"/
  note "copied from $SOURCE"
else
  git clone --quiet --depth 1 --branch "$REF" "$REPO" "$DIR"
  note "cloned $REPO ($REF) at $(git -C "$DIR" rev-parse --short HEAD)"
fi
chown -R "$APP_USER:$APP_USER" "$DIR"
as_app() { runuser -u "$APP_USER" -- env HOME="/var/lib/$APP_USER" bash -c "cd '$DIR' && $*"; }

# ── 3. the database ────────────────────────────────────────────────────
step "Database"
DB_MODE=url
DB_CONTAINER=
if [ -z "$DATABASE_URL" ]; then
  DB_MODE=docker
  DB_CONTAINER=libera-postgres
  docker inspect "$DB_CONTAINER" >/dev/null 2>&1 && die "a container called $DB_CONTAINER exists already — remove it, or give --database-url"
  db_port=5434
  while grep -q LISTEN <<<"$(ss -ltn "sport = :$db_port")"; do db_port=$((db_port + 1)); done
  db_pass=$(openssl rand -hex 24)
  docker run -d --name "$DB_CONTAINER" --restart unless-stopped \
    -p "127.0.0.1:$db_port:5432" \
    -e POSTGRES_USER=libera -e POSTGRES_PASSWORD="$db_pass" -e POSTGRES_DB=libera \
    -v libera_pgdata:/var/lib/postgresql/data postgres:16-alpine >/dev/null
  for _ in $(seq 1 60); do docker exec "$DB_CONTAINER" pg_isready -U libera -d libera >/dev/null 2>&1 && break; sleep 1; done
  docker exec "$DB_CONTAINER" pg_isready -U libera -d libera >/dev/null 2>&1 || die "PostgreSQL did not start (docker logs $DB_CONTAINER)"
  DATABASE_URL="postgres://libera:$db_pass@127.0.0.1:$db_port/libera"
  note "PostgreSQL 16 in the container $DB_CONTAINER, on 127.0.0.1:$db_port (password: random, only in .env)"
else
  psql "$DATABASE_URL" -c 'SELECT 1' >/dev/null 2>&1 || die "the database you gave does not answer"
  note "using the database you gave"
fi

# ── 4. settings, install, build ────────────────────────────────────────
step "Settings and build"
umask 077
cat > "$DIR/.env" <<EOF
# Written by install.sh. The rest is set in the app (Apps and Settings) and kept in the database.
PORT=$PORT
HOST=127.0.0.1
PUBLIC_APP_URL=http://localhost:$PORT
DATABASE_URL=$DATABASE_URL
EOF
umask 022
chown "$APP_USER:$APP_USER" "$DIR/.env"; chmod 600 "$DIR/.env"
as_app "pnpm install --frozen-lockfile --reporter=silent"
as_app "pnpm build >/dev/null"
note "installed and built"
if [ "$SANDBOX" = 1 ]; then
  as_app "pnpm sandbox:build >/dev/null" || die "the code sandbox did not build (try again later with: libera sandbox)"
  note "code sandbox built"
fi

# ── 5. the service ─────────────────────────────────────────────────────
step "Service '$SVC'"
cat > "/etc/systemd/system/$SVC.service" <<EOF
[Unit]
Description=Libera
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
Group=$APP_USER
WorkingDirectory=$DIR
Environment=NODE_ENV=production
ExecStart=$DIR/node_modules/.bin/tsx server/index.ts
Restart=always
RestartSec=3
# a stop is a SIGTERM, and Node then exits with 143: that is a clean stop, not a failure
SuccessExitStatus=143
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now "$SVC" >/dev/null 2>&1
ok=0
for _ in $(seq 1 90); do
  curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && { ok=1; break; }
  sleep 1
done
[ "$ok" = 1 ] || die "the service did not come up — see: journalctl -u $SVC -n 100"
note "running"

# ── 6. the command ─────────────────────────────────────────────────────
step "The 'libera' command"
cat > "$DIR/.libera-install" <<EOF
# Written by install.sh — read by bin/libera.
SVC=$SVC
APP_USER=$APP_USER
DB_MODE=$DB_MODE
DB_CONTAINER=$DB_CONTAINER
INSTALLED=$(date -u +%Y-%m-%dT%H:%MZ)
EOF
chmod 644 "$DIR/.libera-install"
chmod 755 "$DIR/bin/libera"
ln -sf "$DIR/bin/libera" /usr/local/bin/libera
note "/usr/local/bin/libera"

code=$(cat "$DIR/data/secrets/setup-code" 2>/dev/null || true)
host=$(hostname -I 2>/dev/null | awk '{print $1}')
cat <<EOF

${green}${bold}Libera is running.${off}

  On this machine     http://127.0.0.1:$PORT  (it listens here only)
  From your computer  ssh -L $PORT:127.0.0.1:$PORT ${SUDO_USER:-root}@${host:-this-server}
                      then open http://localhost:$PORT
  Setup code          ${bold}${code:-(an account exists already)}${off}
                      the first account is made with it, in the app
  On the internet     libera online your.domain   (HTTPS with an automatic certificate)
  Everything else     libera            (status, doctor, logs, passwords, port, update, backups)

  Before you connect real accounts, read $DIR/SECURITY.md and $DIR/DISCLAIMER.md.
EOF
