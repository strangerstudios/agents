#!/usr/bin/env bash
# Run one job command inside a bubblewrap jail: only the workspace is writable, no host home,
# no loopback/LAN/tailnet/own host (public web ports via a per-job egress proxy), CPU/memory/disk capped, and
# no Claude credentials inside (with --claude, claude reaches the API through a host-side credential proxy).
#
#   jail-run.sh --workspace DIR [--state DIR] [--io DIR] [--egress-log FILE] [--ro-bind-extra SRC:DST]...
#               [--env K=V]... [--cpu 200%] [--mem 6G] [--tasks 512] [--disk 20G] [--gpu] [--claude [--creds FILE]] -- cmd [args...]
#
# Inside: cwd /work (the workspace), HOME=/home/job, the run's io dir at /job, PATH has node,
# claude, and the jobs toolchain (hyperframes, yt-dlp, deno, venv python).
# Jail state lives outside the workspace, in a worker-owned dir (mode 700) per workspace:
#   --state DIR   default $JOBS_STATE_DIR/<sha256(realpath workspace)[0:16]>, JOBS_STATE_DIR
#                 default ~/.local/state/agents-jobs. DIR/home is /home/job (claude sessions persist
#                 there, so --resume works across runs of the same workspace).
#   --io DIR      bound read-write at /job (input.json, progress, result.json). Must not be inside
#                 the workspace.
#   --egress-log  default DIR/egress.log (both proxies log there).
# --ro-bind-extra mounts SRC read-only at DST; DST must be under /opt/job/.
# --claude      start the Claude credential proxy and point ANTHROPIC_BASE_URL at it (claude-executor
#               jobs only); without it the jail has no route to the host's Claude login.
# The jail has no /sys, so the caps are also passed as JOB_CPU_QUOTA (e.g. 400%) and JOB_MEM_MAX (e.g. 8G).
# --disk         max bytes the workspace + jail home + io dir may grow during the run (default $JOBS_DISK_MAX or 20G,
#                0 = no cap): no single file may exceed it (ulimit -f), and a watchdog (every $JOBS_DISK_CHECK_S, 10s)
#                kills the jail when the total grows past it or the host filesystem drops below $JOBS_DISK_MIN_FREE (5G).
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLS_DIR="${JOBS_TOOLS_DIR:-$HOME/.local/share/agents-jobs}"
STATE_ROOT="${JOBS_STATE_DIR:-$HOME/.local/state/agents-jobs}"
NODE_BIN="$(readlink -f "$(command -v node)")"
NODE_DIR="$(dirname "$(dirname "$NODE_BIN")")"
CLAUDE_BIN="$(readlink -f "${JOBS_CLAUDE_BIN:-$HOME/.local/bin/claude}")"
PUPPETEER_CACHE="${PUPPETEER_CACHE_DIR:-$HOME/.cache/puppeteer}"
# Newest pre-installed chrome-headless-shell; downloads can't happen inside the jail.
SHELL_DIR="$(ls -d "$PUPPETEER_CACHE"/chrome-headless-shell/linux-* 2>/dev/null | sort -V | tail -1 || true)"

WS="" STATE="" IO="" EGRESS_LOG="" CPU="200%" MEM="6G" TASKS="1024" DISK="${JOBS_DISK_MAX:-20G}" GPU=0 CLAUDE=0 CREDS="${JOBS_CLAUDE_CREDENTIALS:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json}"
ENVS=() EXTRA=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --workspace) WS="$2"; shift 2 ;;
    --state) STATE="$2"; shift 2 ;;
    --io) IO="$2"; shift 2 ;;
    --egress-log) EGRESS_LOG="$2"; shift 2 ;;
    --ro-bind-extra) EXTRA+=("$2"); shift 2 ;;
    --env) ENVS+=("$2"); shift 2 ;;
    --cpu) CPU="$2"; shift 2 ;;
    --mem) MEM="$2"; shift 2 ;;
    --tasks) TASKS="$2"; shift 2 ;;
    --disk) DISK="$2"; shift 2 ;;
    --gpu) GPU=1; shift ;;
    --claude) CLAUDE=1; shift ;;
    --creds) CREDS="$2"; shift 2 ;;
    --) shift; break ;;
    *) echo "jail-run: unknown arg $1" >&2; exit 2 ;;
  esac
done
die() { echo "jail-run: $*" >&2; exit 2; }
[[ -n "$WS" && $# -gt 0 ]] || die "usage: jail-run.sh --workspace DIR [opts] -- cmd"
[[ -L "$WS" ]] && die "workspace $WS is a symlink; pass its real path"
[[ -d "$WS" ]] || die "workspace $WS is not a directory"
WS="$(readlink -f "$WS")"
[[ -d "$WS" && ! -L "$WS" ]] || die "workspace $WS did not resolve to a directory"

under_ws() { [[ "$1" == "$WS" || "$1" == "$WS"/* ]]; }

DISK_BYTES=0
[[ "$DISK" == "0" ]] || DISK_BYTES="$(numfmt --from=iec "$DISK" 2>/dev/null)" || die "--disk $DISK: expected a size like 20G, or 0"
MIN_FREE_BYTES="$(numfmt --from=iec "${JOBS_DISK_MIN_FREE:-5G}" 2>/dev/null)" || die "JOBS_DISK_MIN_FREE: expected a size like 5G"
DISK_EVERY="${JOBS_DISK_CHECK_S:-10}"
[[ "$DISK_EVERY" =~ ^[0-9]+$ && "$DISK_EVERY" -gt 0 ]] || die "JOBS_DISK_CHECK_S: expected whole seconds"

# A directory only this user controls: created 700 if missing, real (not a symlink), owned by us, outside the workspace.
private_dir() {
  local d="$1"
  [[ -L "$d" ]] && die "$d is a symlink"
  [[ -e "$d" ]] || mkdir -p -m 700 "$d"
  [[ -d "$d" && ! -L "$d" ]] || die "$d is not a directory"
  [[ "$(stat -c %u "$d")" == "$(id -u)" ]] || die "$d is not owned by $(id -un)"
  chmod 700 "$d"
  under_ws "$(readlink -f "$d")" && die "$d is inside the workspace"
  return 0
}

if [[ -z "$STATE" ]]; then
  private_dir "$STATE_ROOT"
  STATE="$STATE_ROOT/$(printf '%s' "$WS" | sha256sum | cut -c1-16)"
fi
private_dir "$STATE"
STATE="$(readlink -f "$STATE")"
JHOME="$STATE/home"
private_dir "$JHOME"
if [[ -n "$IO" ]]; then
  private_dir "$IO"
  IO="$(readlink -f "$IO")"
fi
[[ -n "$EGRESS_LOG" ]] || EGRESS_LOG="$STATE/egress.log"
under_ws "$(readlink -m "$EGRESS_LOG")" && die "egress log must not be inside the workspace"
[[ -L "$EGRESS_LOG" ]] && die "$EGRESS_LOG is a symlink"

RUN_DIR="$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/jobjail.XXXXXX")"
SOCK="$RUN_DIR/egress.sock"
ASOCK="$RUN_DIR/anthropic.sock"

cleanup() {
  [[ -n "${JAIL_PID:-}" ]] && kill -KILL "$JAIL_PID" 2>/dev/null || true
  if [[ -n "${WATCH_PID:-}" ]]; then
    [[ -d "${RUN_DIR:-}" ]] && : > "$RUN_DIR/stop-watch" 2>/dev/null || true
    pkill -P "$WATCH_PID" 2>/dev/null || true
    kill "$WATCH_PID" 2>/dev/null || true
    pkill -P "$WATCH_PID" 2>/dev/null || true
    wait "$WATCH_PID" 2>/dev/null || true
  fi
  [[ -n "${PROXY_PID:-}" ]] && kill "$PROXY_PID" 2>/dev/null || true
  [[ -n "${APROXY_PID:-}" ]] && kill "$APROXY_PID" 2>/dev/null || true
  rm -rf "$RUN_DIR"
}
trap cleanup EXIT

node "$HERE/egress-proxy.mjs" "$SOCK" "$EGRESS_LOG" >/dev/null &
PROXY_PID=$!
SOCKS=("$SOCK")
BRIDGES="/run/jobs/egress.sock=3128"
if [[ $CLAUDE -eq 1 ]]; then
  JOBS_CLAUDE_CREDENTIALS="$CREDS" node "$HERE/anthropic-proxy.mjs" "$ASOCK" "$EGRESS_LOG" >/dev/null &
  APROXY_PID=$!
  SOCKS+=("$ASOCK")
  BRIDGES+=" /run/jobs/anthropic.sock=3129"
fi
socks_up() { local s; for s in "${SOCKS[@]}"; do [[ -S "$s" ]] || return 1; done; }
for _ in $(seq 50); do socks_up && break; sleep 0.05; done
socks_up || { echo "jail-run: proxies did not start" >&2; exit 1; }

ARGS=(
  --unshare-all --die-with-parent --new-session --hostname job
  --ro-bind /usr /usr
  --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin --symlink usr/sbin /sbin
  --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run
  --dir /run/jobs --ro-bind "$SOCK" /run/jobs/egress.sock
  --ro-bind "$HERE" /opt/jail
  --bind "$WS" /work
  --bind "$JHOME" /home/job
  --ro-bind "$NODE_DIR" "$NODE_DIR"
  --ro-bind "$CLAUDE_BIN" /opt/claude/claude
  --ro-bind "$TOOLS_DIR" "$TOOLS_DIR"
  --ro-bind-try "$PUPPETEER_CACHE" /opt/puppeteer
  --chdir /work
  --clearenv
  --setenv HOME /home/job
  --setenv USER job
  --setenv PATH "$TOOLS_DIR/bin:$TOOLS_DIR/venv/bin:$NODE_DIR/bin:/opt/claude:/usr/local/bin:/usr/bin:/bin"
  --setenv LANG C.UTF-8
  --setenv TMPDIR /tmp
  --setenv PUPPETEER_CACHE_DIR /opt/puppeteer
  --setenv CLAUDE_CONFIG_DIR /home/job/.claude
  --setenv DISABLE_AUTOUPDATER 1
  --setenv JOB_WORKSPACE /work
  --setenv JOB_CPU_QUOTA "$CPU" --setenv JOB_MEM_MAX "$MEM"
)
[[ -n "$IO" ]] && ARGS+=(--bind "$IO" /job)
[[ $CLAUDE -eq 1 ]] && ARGS+=(--ro-bind "$ASOCK" /run/jobs/anthropic.sock)
[[ -n "$SHELL_DIR" ]] && ARGS+=(--setenv HYPERFRAMES_BROWSER_PATH "/opt/puppeteer/chrome-headless-shell/$(basename "$SHELL_DIR")/chrome-headless-shell-linux64/chrome-headless-shell")
for spec in "${EXTRA[@]}"; do
  src="${spec%%:*}" dst="${spec#*:}"
  [[ "$spec" == *:* && -e "$src" ]] || die "--ro-bind-extra $spec: source missing"
  [[ "$dst" =~ ^/opt/job(/[A-Za-z0-9._-]+)+$ && "$dst" != *..* ]] || die "--ro-bind-extra $spec: destination must be under /opt/job/"
  ARGS+=(--ro-bind "$(readlink -f "$src")" "$dst")
done
for f in /etc/resolv.conf /etc/hosts /etc/nsswitch.conf /etc/passwd /etc/group /etc/localtime /etc/ld.so.cache \
         /etc/ld.so.conf /etc/ld.so.conf.d /etc/ssl /etc/ca-certificates /etc/fonts /etc/alternatives /etc/mime.types \
         /etc/os-release /etc/lsb-release /etc/gai.conf /etc/host.conf /etc/ImageMagick-6 /etc/vulkan /etc/OpenCL; do
  [[ -e "$f" ]] && ARGS+=(--ro-bind "$f" "$f")
done
[[ $GPU -eq 1 && -e /dev/dri ]] && ARGS+=(--dev-bind /dev/dri /dev/dri)
for kv in "${ENVS[@]}"; do ARGS+=(--setenv "${kv%%=*}" "${kv#*=}"); done
# Last, so job env can't override them: proxies, and (--claude) a placeholder Claude token the credential proxy swaps for the real one.
ARGS+=(
  --setenv HTTPS_PROXY http://127.0.0.1:3128 --setenv https_proxy http://127.0.0.1:3128
  --setenv HTTP_PROXY http://127.0.0.1:3128 --setenv http_proxy http://127.0.0.1:3128
  --setenv NO_PROXY localhost,127.0.0.1,::1 --setenv no_proxy localhost,127.0.0.1,::1
  --unsetenv ANTHROPIC_API_KEY --unsetenv ANTHROPIC_AUTH_TOKEN
  --unsetenv ANTHROPIC_BASE_URL --unsetenv CLAUDE_CODE_OAUTH_TOKEN
)
[[ $CLAUDE -eq 1 ]] && ARGS+=(--setenv ANTHROPIC_BASE_URL http://127.0.0.1:3129 --setenv CLAUDE_CODE_OAUTH_TOKEN jail-placeholder)

# Inside: bridge the proxy sockets to 127.0.0.1 ports, run the command, stop the bridge. BRIDGES is fixed text from above.
JAIL_SH='node /opt/jail/bridge.mjs '"$BRIDGES"' & sleep 0.2; "$@"; rc=$?; kill %1 2>/dev/null; exit $rc'

# Disk: bytes used by everything the job can write on the host (du, allocated blocks) and the host's free space.
DISK_PATHS=("$WS" "$JHOME")
[[ -n "$IO" ]] && DISK_PATHS+=("$IO")
disk_used() { nice -n 19 ionice -c 3 du -sx -B1 "${DISK_PATHS[@]}" 2>/dev/null | awk '{ s += $1 } END { print s + 0 }' 2>/dev/null; }
disk_free() { df -B1 --output=avail "${DISK_PATHS[@]}" 2>/dev/null | awk 'NR > 1 && (m == "" || $1 < m) { m = $1 } END { print m + 0 }' 2>/dev/null; }
if (( DISK_BYTES > 0 )); then
  (( $(disk_free) >= MIN_FREE_BYTES )) || die "host disk has less than ${JOBS_DISK_MIN_FREE:-5G} free; not starting the job"
  DISK_BASE="$(disk_used)" || true
  [[ "$DISK_BASE" =~ ^[0-9]+$ ]] || DISK_BASE=0
  ulimit -f $(( DISK_BYTES / 1024 ))
fi

# No core dumps: they'd land in /work or be handed to the host's crash handler.
ulimit -c 0

# Background the jail (stdin passed explicitly; a background job would get /dev/null) so the disk watchdog can stop it.
exec 3<&0
systemd-run --user --scope --quiet --collect \
  -p CPUQuota="$CPU" -p MemoryMax="$MEM" -p MemorySwapMax=0 -p TasksMax="$TASKS" -- \
  nice -n 10 ionice -c 3 \
  bwrap "${ARGS[@]}" /bin/sh -c "$JAIL_SH" job "$@" <&3 3<&- &
JAIL_PID=$!
exec 3<&-
if (( DISK_BYTES > 0 )); then
  (
    trap 'exit 0' TERM INT
    while sleep "$DISK_EVERY"; do
      [[ ! -e "$RUN_DIR/stop-watch" ]] && kill -0 "$JAIL_PID" 2>/dev/null || exit 0
      used="$(disk_used)" || true
      free="$(disk_free)" || true
      [[ ! -e "$RUN_DIR/stop-watch" ]] && kill -0 "$JAIL_PID" 2>/dev/null || exit 0
      [[ "$used" =~ ^[0-9]+$ && "$free" =~ ^[0-9]+$ ]] || continue
      grown=$(( used - DISK_BASE ))
      if (( grown > DISK_BYTES || free < MIN_FREE_BYTES )); then
        printf 'jail-run: disk cap hit (job wrote %s bytes, cap %s; host free %s, floor %s); job killed\n' \
          "$grown" "$DISK_BYTES" "$free" "$MIN_FREE_BYTES" > "$RUN_DIR/disk-cap.tmp"
        mv "$RUN_DIR/disk-cap.tmp" "$RUN_DIR/disk-cap"
        kill -KILL "$JAIL_PID" 2>/dev/null || true
        exit 0
      fi
    done
  ) </dev/null >/dev/null 2>&1 &
  WATCH_PID=$!
fi
rc=0
wait "$JAIL_PID" || rc=$?
JAIL_PID=""
: > "$RUN_DIR/stop-watch" 2>/dev/null || true
if [[ -e "$RUN_DIR/disk-cap" ]]; then
  cat "$RUN_DIR/disk-cap" >&2
  rc=75
fi
exit "$rc"
