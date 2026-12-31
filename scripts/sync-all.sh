#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
sync_usage() {
  printf '%s\n' 'Usage: just sync [--instance <name>] [scope] [options]' \
    'Scopes: --app <app-id> [--dry-run] [--shared-component-api], --streaming-only' \
    'Native helper changes use normal explicitly admitted full dev sync' \
    'Shared additions: --shared-component-api with --app <app-id>; retired fixed app/tab scopes refuse before transport' \
    'Options: -a|--app-only, -c|--skip-compile, --prebuilt <folder> (native programs of `just native-build`), -f|--skip-framework, -o|--skip-configs, -n|--no-restart, --restart-session, --clear-webkit-data' \
    'Fixed scopes have their own required runtime refresh; do not combine them with app-only or restart overrides.' \
    'Use the instance reservation protocol before deployment; --help does not sync or acquire the deployment lock.'
}
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then sync_usage; exit 0; fi
bash "$ROOT_DIR/scripts/check-custom-packages.sh" >&2
python3 "$ROOT_DIR/scripts/check-mkosi-extra-libs.py" >&2
# New source-derived path owns its validation/locking; never fall through into
# global transpilation, native compilation or a full app deployment.
for argument in "$@"; do
  case "$argument" in --desktop-audio-only|--desktop-popovers-only|--desktop-widgets-only)
    echo "Retired desktop migration scope; use --app org.appmage.DesktopShell --shared-component-api." >&2; exit 2 ;; esac
  if [[ "$argument" == --app ]]; then
    exec node "$ROOT_DIR/scripts/sync-app.mjs" "$@"
  fi
done
# Different machines still share host transpilation/generated assets. Never
# prepare two deployments concurrently; flock releases automatically on exit.
mkdir -p "$ROOT_DIR/.runtime/locks"
exec 9>"$ROOT_DIR/.runtime/locks/sync-all.lock"
flock -w 180 9 || { echo 'Sync preparation busy; retry after current sync completes.' >&2; exit 1; }

# .runtime is commonly a symlink to external storage (see build-os.sh's own
# comment on this). Only $ROOT_DIR is bind-mounted into the containers this
# script launches below, so that symlink dangles inside them -- a build
# writing to .runtime/build/... (pam_session/remote-input/remote-capture-poc)
# fails with a confusing "No such file or directory" even though mkdir -p
# just created it on the host. Computed once, script-wide, so every docker
# invocation below gets it regardless of which flags/branches run.
OPT_DATA_MOUNT=""
if [ -d "/opt-data" ]; then
  OPT_DATA_MOUNT="-v /opt-data:/opt-data"
fi
if [ -L "$ROOT_DIR/.runtime" ]; then
  RUNTIME_TARGET="$(readlink -f "$ROOT_DIR/.runtime")"
  if [ -d "$RUNTIME_TARGET" ] && [ "$RUNTIME_TARGET" != "$ROOT_DIR/.runtime" ]; then
    OPT_DATA_MOUNT="$OPT_DATA_MOUNT -v $RUNTIME_TARGET:$RUNTIME_TARGET"
  fi
fi
# Rust build output lives under .runtime (a plain folder, or a link to
# APPMAGE_RUNTIME_DIR), never inside crate folders (scripts/lib/cargo-target.sh). Run before any cargo container build.
source "$ROOT_DIR/scripts/lib/cargo-target.sh"
CARGO_TARGETS_READY=0
prepare_cargo_targets() {
  (( CARGO_TARGETS_READY )) && return 0
  cargo_target_guard "$ROOT_DIR"
  cargo_target_link_all "$ROOT_DIR"
  OPT_DATA_MOUNT="$OPT_DATA_MOUNT $(cargo_target_mount_args "$ROOT_DIR")"
  CARGO_TARGETS_READY=1
}

# STORE/INSTANCE_NAME resolution happens AFTER CLI parsing below (--instance
# can override INSTANCE_NAME) -- see the "Resolve target instance" block
# right after the parse loop.
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"
INSTANCE_NAME="${APPMAGE_DEVICE_NAME:-default}"

# Development deploys directly to its writable ext4 /usr. Configuration that
# must live in /etc is staged in /usr/share/factory/etc and applied through the
# same materializer used by immutable images.
GUEST_BASE="${GUEST_APPMAGE_BASE:-/usr/share/appmage}"
GUEST_APPS="$GUEST_BASE/web-runtime/apps"
GUEST_CORE="$GUEST_APPS/system-ui-server"
GUEST_OS_CORE="$GUEST_APPS/user-session-server"
# One OAuth application for dev and release (2026-09-08). Prefer the shared
# file; fall back to the old dev-specific name if someone still has one.
ONLINE_ACCOUNTS_SECRET="$ROOT_DIR/.secrets/online-accounts.env"
[[ -s "$ONLINE_ACCOUNTS_SECRET" ]] || ONLINE_ACCOUNTS_SECRET="$ROOT_DIR/.secrets/online-accounts.dev.env"

# Parse CLI options
SKIP_COMPILE=0
PREBUILT=""
SKIP_FRAMEWORK=0
SKIP_CONFIGS=0
NO_RESTART=0
APP_ONLY=0
STREAMING_ONLY=0
AGENT_CONTROL_ONLY=0
SCREENSHOT_ONLY=0
RESTART_SESSION=0
CLEAR_WEBKIT_DATA=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-contract-only)
      if [[ $# -lt 2 ]]; then
        echo '--app-contract-only is retired; use --app <app-id>.' >&2
        exit 2
      fi
      case "$2" in terminal)
        echo 'Terminal is packaged; use --app org.appmage.Terminal (and --shared-component-api only when needed). Native changes use the normal full dev sync.' >&2; exit 2 ;;
        text-editor)
        echo 'Text Editor is packaged; use --app org.appmage.TextEditor (and --shared-component-api only when needed).' >&2; exit 2 ;;
        files)
        echo 'Files is packaged; use --app org.appmage.Files (and --shared-component-api only when needed).' >&2; exit 2 ;; *)
        echo "Unknown app contract scope: $2" >&2; exit 2 ;; esac
      ;;
    --shared-tabs)
      echo '--shared-tabs is retired; use --app <app-id> --shared-component-api for an explicitly admitted shared change.' >&2; exit 2
      ;;
    --screenshot-only)
      echo 'Screenshot is packaged; use --app org.appmage.Screenshot (and --shared-component-api when updating its shared host).' >&2; exit 2 ;;
    --machines-native)
      echo 'Machines is packaged; use --app org.appmage.Machines, or an explicitly admitted full dev sync for native viewer changes.' >&2; exit 2 ;;
    --machines-only)
      echo 'Machines is packaged; use --app org.appmage.Machines (and --shared-component-api for shared changes).' >&2; exit 2 ;;
    --agent-control-only)
      echo 'The old agent-control scope contains retired flat app paths; use manifest-derived --app <id> --shared-component-api or an explicitly coordinated full dev sync for native changes.' >&2; exit 2 ;;
    --streaming-only)
      STREAMING_ONLY=1
      shift
      ;;
    -a|--app-only)
      APP_ONLY=1
      SKIP_COMPILE=1
      SKIP_FRAMEWORK=1
      SKIP_CONFIGS=1
      NO_RESTART=1
      shift
      ;;
    -c|--skip-compile)
      SKIP_COMPILE=1
      shift
      ;;
    --prebuilt)
      PREBUILT="${2:?--prebuilt <folder>}"
      shift 2
      ;;
    -f|--skip-framework)
      SKIP_FRAMEWORK=1
      shift
      ;;
    -o|--skip-configs)
      SKIP_CONFIGS=1
      shift
      ;;
    -n|--no-restart)
      NO_RESTART=1
      shift
      ;;
    --restart-session)
      RESTART_SESSION=1
      shift
      ;;
    --clear-webkit-data)
      CLEAR_WEBKIT_DATA=1
      shift
      ;;
    --instance)
      INSTANCE_NAME="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      sync_usage >&2
      exit 1
      ;;
  esac
done

if [[ "$SCREENSHOT_ONLY" -eq 1 && ( "$APP_ONLY" -eq 1 || "$STREAMING_ONLY" -eq 1 || "$AGENT_CONTROL_ONLY" -eq 1 || "$NO_RESTART" -eq 1 || "$RESTART_SESSION" -eq 1 ) ]]; then
  echo "--screenshot-only requires its own coordinated runtime restart; do not combine with other scopes/restart overrides." >&2
  exit 2
fi
if [[ "$AGENT_CONTROL_ONLY" -eq 1 && ( "$APP_ONLY" -eq 1 || "$STREAMING_ONLY" -eq 1 || "$SCREENSHOT_ONLY" -eq 1 || "$NO_RESTART" -eq 1 || "$RESTART_SESSION" -eq 1 ) ]]; then
  echo "--agent-control-only requires its own coordinated runtime restart; do not combine with other scopes/restart overrides." >&2
  exit 2
fi

# Resolve target instance via the same registry `run`/`write`/`logs` use
# (scripts/lib/instance-store.sh) -- the old standalone `.runtime/devices.json`
# "active device" pointer (device-add/device-use/device-list) was removed
# 2026-09-06 once this was the last remaining consumer of it (TASK-163).
registry_host=""; registry_port=""; registry_user=""
if entry="$("$STORE" show --name "$INSTANCE_NAME" 2>/dev/null)"; then
  if [[ "$(jq -r '.type' <<<"$entry")" == "hardware" ]]; then
    registry_host="$(jq -r '.host' <<<"$entry")"
    registry_port="$(jq -r '.port' <<<"$entry")"
    registry_user="$(jq -r '.user' <<<"$entry")"
  else
    registry_host="localhost"
    registry_port="$(jq -r '.sshPort // empty' <<<"$entry")"
    registry_user="root"
  fi
fi
# Never another machine than the one named: an instance this checkout doesn't know used to mean port 2222 of this
# computer, whatever listens there. Only "default" has that port by convention.
if [[ -z "${VM_SSH_HOST:-}${VM_SSH_PORT:-}" && -z "$registry_port" && ( "$INSTANCE_NAME" != default || "$registry_host" != localhost ) ]]; then
  if [[ -z "$registry_host" ]]; then
    echo "Instance '$INSTANCE_NAME' is not in $(readlink -f "$ROOT_DIR/.runtime" 2>/dev/null || echo "$ROOT_DIR/.runtime")/instances.json. See 'just instance list'; in a git worktree .runtime has to be a link to the main checkout's runtime." >&2
  else
    echo "Instance '$INSTANCE_NAME' has no SSH port in the instance list, so there is nothing to sync to." >&2
  fi
  exit 2
fi
VM_SSH_HOST="${VM_SSH_HOST:-${registry_host:-localhost}}"
VM_SSH_PORT="${VM_SSH_PORT:-${registry_port:-2222}}"
VM_SSH_USER="${VM_SSH_USER:-${registry_user:-root}}"
VM_SSH_PASSWORD="${VM_SSH_PASSWORD:-root}"
VM_SSH_KEY="${APPMAGE_DEVICE_KEY:-$ROOT_DIR/.runtime/ssh/appmage-dev}"
# Without the key ssh would ask for a password, on the screen of whoever sits at this computer.
[[ -r "$VM_SSH_KEY" ]] || { echo "The development SSH key $VM_SSH_KEY is missing; nothing was synced." >&2; exit 2; }
VM_SSH_CONTROL_DIR="/tmp/appmage-ssh-$UID"
mkdir -p "$VM_SSH_CONTROL_DIR"
ssh_common=(-i "$VM_SSH_KEY" -o BatchMode=yes -o ControlMaster=auto -o ControlPersist=10m -o "ControlPath=$VM_SSH_CONTROL_DIR/%C" -o ServerAliveInterval=5 -o ServerAliveCountMax=3)

# Compatibility shim for existing copy calls. Development now uses the
# workspace key and shared ControlMaster; the password argument is ignored.
sshpass() {
  [[ "${1:-}" == "-p" ]] && shift 2
  program="$1"; shift
  command "$program" "${ssh_common[@]}" "$@"
}

source_rules_passed=""  # never taken from the caller's environment
validate_agent_platform_assets() {
  # Once per sync: it takes a minute. What is edited while the sync compiles is copied unchecked; the build checks again.
  [[ -z "$source_rules_passed" ]] || return 0
  scripts/check-source-rules.sh  # every check of the source tree; the same list as the build
  source_rules_passed=1
}

sync_agent_platform_assets() {
  validate_agent_platform_assets

  echo "==> [Sync] Syncing agent runtime docs..."
  "${ssh_base[@]}" "mkdir -p /usr/share/doc/appmage/ai-agent"
  rsync -az --delete --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    project/docs/ai-agent/ "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/doc/appmage/ai-agent/"

  echo "==> [Sync] Syncing generated agent contracts..."
  "${ssh_base[@]}" "mkdir -p /usr/share/appmage/agent-contracts"
  rsync -az --delete --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    project/agent-contracts/generated/ "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/appmage/agent-contracts/"

  echo "==> [Sync] Syncing creator coverage inventory..."
  "${ssh_base[@]}" "mkdir -p /usr/share/appmage/creator"
  rsync -az --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    project/creator/coverage.yaml "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/appmage/creator/coverage.yaml"

  echo "==> [Sync] Syncing system Automation Catalog..."
  "${ssh_base[@]}" "mkdir -p /usr/share/appmage/automation"
  rsync -az --delete --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    mkosi.extra/usr/share/appmage/automation/ "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/appmage/automation/"

  echo "==> [Sync] Syncing web fontconfig (desktop shell FONTCONFIG_FILE)..."
  "${ssh_base[@]}" "mkdir -p /usr/share/appmage/fontconfig"
  rsync -az --delete --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    mkosi.extra/usr/share/appmage/fontconfig/ "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/appmage/fontconfig/"

  echo "==> [Sync] Syncing factory agents.md bootstrap (existing homes preserved)..."
  rsync -az --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    mkosi.extra/AGENTS.md "$VM_SSH_USER@$VM_SSH_HOST:/"
  "${ssh_base[@]}" "mkdir -p /usr/share/factory/etc/claude-code"
  rsync -az --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    mkosi.extra/etc/claude-code/CLAUDE.md "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/factory/etc/claude-code/CLAUDE.md"
  "${ssh_base[@]}" "/usr/lib/appmage/appmage-etc-sync --generate-manifest && /usr/lib/appmage/appmage-etc-sync --path claude-code/CLAUDE.md"
  "${ssh_base[@]}" "mkdir -p /etc/skel"
  rsync -az --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    mkosi.extra/etc/skel/agents.md "$VM_SSH_USER@$VM_SSH_HOST:/etc/skel/agents.md"
}

if [[ "$RESTART_SESSION" -eq 1 && ( "$NO_RESTART" -eq 1 || "$APP_ONLY" -eq 1 ) ]]; then
  echo "--restart-session cannot be combined with --no-restart or --app-only" >&2
  exit 1
fi

# Safety check (TASK-206): Ensure no system systemd unit declares RuntimeDirectory=appmage or WorkingDirectory=/run/appmage
if grep -Eiq '^(RuntimeDirectory|WorkingDirectory)\s*=\s*(appmage|/run/appmage)\s*$' "$ROOT_DIR"/mkosi.extra/usr/lib/systemd/system/*.service 2>/dev/null; then
  echo "FATAL: Systemd system service in mkosi.extra cannot declare RuntimeDirectory=appmage or WorkingDirectory=/run/appmage (causes recursive ownership hijacking of /run/appmage and Btrfs root subvolume /etc). Use a scoped subdirectory like 'appmage/<subsystem>'." >&2
  exit 1
fi

ssh_base=(
  ssh "${ssh_common[@]}" -p "$VM_SSH_PORT"
  -o StrictHostKeyChecking=no
  -o UserKnownHostsFile=/dev/null
  -o LogLevel=ERROR
  "$VM_SSH_USER@$VM_SSH_HOST"
)

# The app code asks for the administrator's password through the session agent (Root1's
# SessionElevationAuthenticate). An older agent doesn't know the request and every administrator
# prompt fails, so app code alone never goes onto such a machine.
if [[ "$APP_ONLY" -eq 1 ]]; then
  answer=0; "${ssh_base[@]}" "grep -aq SessionElevationAuthenticate /usr/bin/appmage-session-agent" || answer=$?
  if [[ "$answer" -eq 255 ]]; then   # ssh's own number: no connection, so the machine said nothing about its programs
    echo "Error: no connection to '$INSTANCE_NAME' ($VM_SSH_HOST:$VM_SSH_PORT); nothing was synced. Try again when it answers." >&2
    exit 1
  elif [[ "$answer" -ne 0 ]]; then
    echo "Error: this machine's /usr/bin/appmage-session-agent is older than the app code: every administrator prompt would fail." >&2
    echo "Run the full sync once (just sync --instance $INSTANCE_NAME), then -a works again." >&2
    exit 1
  fi
fi

# Subsystem extensions make the merged /usr view read-only. Development sync
# handles that detail automatically: expose the writable base, update it, then
# restore the subsystem view before restarting consumers. /etc stays writable.
usr_extension_unmerged=0
relock_guest_usr() {
  if [[ "$usr_extension_unmerged" -eq 1 ]]; then
    "${ssh_base[@]}" "systemd-sysext refresh"
    usr_extension_unmerged=0
  fi
}
trap 'relock_guest_usr; if [[ -n "${APP_PACKAGES_STAGE:-}" && "$APP_PACKAGES_STAGE" == /tmp/appmage-packages-sync-* ]]; then rm -r -- "$APP_PACKAGES_STAGE"; fi' EXIT
validate_agent_platform_assets
"${ssh_base[@]}" "test -f /usr/lib/appmage/development-mode && systemd-sysext unmerge"
usr_extension_unmerged=1

# Scoped media updates stay on the canonical sync allowlist.
if [[ "$STREAMING_ONLY" -eq 1 ]]; then
  if [[ "$SKIP_COMPILE" -ne 1 ]]; then
    "$ROOT_DIR/scripts/ensure-shell-builder.sh"
    prepare_cargo_targets
    docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/appmage-streamd appmage-shell-builder cargo build --release --locked
    mkdir -p "$ROOT_DIR/.runtime/build"
    docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace appmage-shell-builder \
      cc -O2 -Wall -Wextra -Werror subsystems/web-runtime/remote-sessiond/pam_session.c \
      -o .runtime/build/appmage-remote-pam-session -lpam
  fi
  for relative in \
    subsystems/web-runtime/apps/system-ui-server/src/server/services/RemoteSessionService.js \
    subsystems/web-runtime/apps/system-ui-server/src/server/services/machines/providers/IncusGraphicsConfigurator.js \
    subsystems/web-runtime/apps/system-ui-server/src/server/services/machines/providers/IncusProvider.js; do
    destination="$GUEST_APPS/${relative#subsystems/web-runtime/apps/}"
    just write --instance "$INSTANCE_NAME" "$destination" "$ROOT_DIR/$relative"
  done
  just write --instance "$INSTANCE_NAME" /usr/lib/appmage/appmage-remote-login-session.py "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-remote-login-session.py"
  just run --instance "$INSTANCE_NAME" -- chmod 0755 /usr/lib/appmage/appmage-remote-login-session.py
  just write --instance "$INSTANCE_NAME" /usr/lib/appmage/appmage-remote-pam-session.new "$ROOT_DIR/.runtime/build/appmage-remote-pam-session"
  just run --instance "$INSTANCE_NAME" -- chmod 0755 /usr/lib/appmage/appmage-remote-pam-session.new
  just run --instance "$INSTANCE_NAME" -- mv /usr/lib/appmage/appmage-remote-pam-session.new /usr/lib/appmage/appmage-remote-pam-session
  just write --instance "$INSTANCE_NAME" /usr/bin/appmage-streamd.new "$ROOT_DIR/subsystems/web-runtime/appmage-streamd/target/release/appmage-streamd"
  just run --instance "$INSTANCE_NAME" -- chmod 0755 /usr/bin/appmage-streamd.new
  just run --instance "$INSTANCE_NAME" -- mv /usr/bin/appmage-streamd.new /usr/bin/appmage-streamd
  relock_guest_usr
  if [[ "$NO_RESTART" -ne 1 ]]; then
    mapfile -t streaming_units < <(just run --instance "$INSTANCE_NAME" -- \
      systemctl list-units --type=service --state=active --no-legend --plain 'user-session-server@*.service' | awk '{print $1}')
    for streaming_unit in "${streaming_units[@]}"; do
      just run --instance "$INSTANCE_NAME" -- systemctl restart "$streaming_unit"
    done
    just run --instance "$INSTANCE_NAME" -- systemctl restart appmage-machine-agent.service appmage-streamd-system.service
  fi
  exit 0
fi

# TASK-641: the file name index is a per-user unit wanted by graphical-session.target. Its
# binary and unit file come with a full sync or an image; this enables it on every sync (while
# /usr is still writable) so an instance that already has them gets it, and the namespace
# refresh below starts it for each logged-in user.
enable_guest_user_units() {
  "${ssh_base[@]}" "if [ -f /usr/lib/systemd/user/appmage-file-index.service ] && [ -x /usr/bin/appmage-file-index ]; then mkdir -p /usr/lib/systemd/user/graphical-session.target.wants && ln -sfn ../appmage-file-index.service /usr/lib/systemd/user/graphical-session.target.wants/appmage-file-index.service; fi"
}

# A sysext merge changes the host mount namespace, but already-running services
# keep the namespace in which they were started. Refresh every runtime that can
# serve or cache UI assets; do not assume the desktop UID is always 1000.
refresh_guest_runtime_namespaces() {
  echo "==> [Sync] Refreshing services retained across the sysext merge..."
  "${ssh_base[@]}" "bash -s" <<'EOF'
set -Eeuo pipefail
# Report the failing static deployment command before SSH returns its status.
# Never include environment variables, credentials or service output here.
trap 'sync_status=$?; printf "[Sync] runtime refresh failed at line %s with status %s: %s\n" "$LINENO" "$sync_status" "$BASH_COMMAND" >&2; exit "$sync_status"' ERR

greeter_was_active=0
if id greeter >/dev/null 2>&1 && pgrep -u greeter -f 'shell --login-mode' >/dev/null 2>&1; then
  greeter_was_active=1
fi

systemctl restart user-session-gateway.service

mapfile -t runtime_units < <(
  systemctl list-units --type=service --state=active --no-legend --plain \
    'user-session-server@*.service' | awk '{print $1}'
)
# An older image may still run a session server this tree has retired (masked,
# such as root's): end it. Restarting a masked unit fails the whole sync.
kept_units=()
for unit in "${runtime_units[@]}"; do
  if [[ "$(systemctl is-enabled "$unit" 2>/dev/null || true)" == masked* ]]; then
    systemctl stop "$unit"
    continue
  fi
  systemctl restart "$unit"
  kept_units+=("$unit")
done
runtime_units=("${kept_units[@]}")

for unit in "${runtime_units[@]}"; do
  uid="${unit#user-session-server@}"
  uid="${uid%.service}"
  user_name="$(getent passwd "$uid" | cut -d: -f1)"
  if [[ -n "$user_name" ]] && timeout 8s systemctl --user -M "${user_name}@" is-active default.target >/dev/null 2>&1; then
    # The login can disappear between the probe and a later command (for
    # example when an encrypted homed profile locks). Never let a stale
    # user-manager bridge wedge the entire host sync indefinitely.
    timeout 8s systemctl --user -M "${user_name}@" daemon-reload || continue
    timeout 8s systemctl --user -M "${user_name}@" reset-failed || true
    timeout 12s systemctl --user -M "${user_name}@" restart appmage-session-agent.service || printf '[Sync] warning: session agent restart failed for UID %s\n' "$uid" >&2
    # TASK-641: the file name index runs for every desktop user (start is a no-op when running).
    if [[ -f /usr/lib/systemd/user/appmage-file-index.service ]]; then
      timeout 8s systemctl --user -M "${user_name}@" start appmage-file-index.service || printf '[Sync] warning: file index start failed for UID %s\n' "$uid" >&2
    fi
    # A hard restart, not try-restart: the shell process survives
    # user-session-server@<uid>'s own restart above (its own PID never
    # changes) but its open connection to that backend gateway does not --
    # left running, it goes unresponsive to RPC/IPC without ever crashing or
    # exiting, so try-restart's "only touch it if already active" check sees
    # a perfectly normal-looking active unit and does nothing. Unconditional
    # restart forces a fresh shell process with a fresh connection every
    # time this runs, which only happens right after the backend it depends
    # on was itself just restarted.
    timeout 15s systemctl --user -M "${user_name}@" restart appmage-desktop-shell.service || printf '[Sync] warning: desktop shell restart failed for UID %s\n' "$uid" >&2
    # TASK-189 Phase 5: the Browser's own process, only when it is running (its windows close).
    timeout 15s systemctl --user -M "${user_name}@" try-restart appmage-browser.service || printf '[Sync] warning: browser restart failed for UID %s\n' "$uid" >&2
  fi
done

# Restarting greetd is safe only while its greeter owns the display. A logged-in
# desktop must never be terminated merely to refresh development assets.
if [[ "$greeter_was_active" -eq 1 ]]; then
  systemctl restart greetd.service
fi
EOF
}

# Validate JavaScript syntax and scope safety before proceeding
echo "==> [Sync] Validating JavaScript client syntax and scope safety..."
node "$ROOT_DIR/scripts/i18n-tool.js" --check-syntax

# Run host-side RPC transpiler
echo "==> [Sync] Transpiling RPC files on host..."
bun "$ROOT_DIR/scripts/transpile-rpcs.mjs"

# Validate the pinned toolchain before any optional or mandatory native build.
"$ROOT_DIR/scripts/ensure-shell-builder.sh"
validate_agent_platform_assets








# Compile shell and pty-helper binaries using docker builder if not skipped
APP_PACKAGES_STAGE="$(mktemp -d /tmp/appmage-packages-sync-XXXXXXXX)"
node "$ROOT_DIR/scripts/stage-app-packages.mjs" "$ROOT_DIR" "$APP_PACKAGES_STAGE"

if [ -n "$PREBUILT" ]; then
  [ "$SKIP_COMPILE" -ne 1 ] || { echo "--prebuilt replaces compiling; do not combine it with --app-only or --skip-compile." >&2; exit 2; }
  echo "==> [Sync] Taking the native programs from $PREBUILT..."
  "$ROOT_DIR/scripts/native-build.sh" --install "$PREBUILT"
elif [ "$SKIP_COMPILE" -ne 1 ]; then
  prepare_cargo_targets
  # --user and CARGO_HOME must match build-os.sh's docker cargo invocations
  # exactly (see scripts/build-os.sh) -- confirmed live (2026-08-22) that
  # without this, `just sync` after a `just build-os` (or vice versa)
  # always did a full ~3min recompile instead of an incremental one, even
  # for a one-line change. Two real causes: (1) without --user, this ran
  # as root inside the container, leaving target/ artifacts root-owned
  # and unusable to build-os.sh's host-UID run afterward; (2) without a
  # shared CARGO_HOME, each script cached dependency sources at a
  # different absolute path, which cargo's build fingerprints include --
  # a different CARGO_HOME invalidates the fingerprint cache even though
  # nothing actually changed.
  echo "==> [Sync] Compiling shell binary inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/shell appmage-shell-builder cargo build --release --locked --features dev-dialog-automation
  echo "==> [Sync] Compiling appmage-wakeword-server binary inside Docker..."
  "$ROOT_DIR/scripts/fetch-sherpa-onnx.sh"
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/wakeword-server appmage-shell-builder cargo build --release --locked
  speech_tree=$(mktemp -d "$ROOT_DIR/.runtime/sync-speech.XXXXXXXX")
  "$ROOT_DIR/scripts/fetch-moonshine.sh" "$speech_tree"
  docker run --pull=never --rm --network none --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/local-speech-server appmage-shell-builder cargo build --release --offline --locked
  install -m755 subsystems/web-runtime/local-speech-server/target/release/appmage-local-speech-server "$speech_tree/usr/lib/appmage/local-speech-server/"
  echo "==> [Sync] Compiling pty-helper binary inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/pty-helper appmage-shell-builder cargo build --release --locked
  echo "==> [Sync] Compiling session privilege agent inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/session-agent appmage-shell-builder cargo build --release --locked
  echo "==> [Sync] Compiling file name index inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/file-index appmage-shell-builder cargo build --release --locked
  echo "==> [Sync] Compiling etc-sync binary inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/etc-sync appmage-shell-builder cargo build --release --locked
  echo "==> [Sync] Compiling password check binary inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/pam-auth-helper appmage-shell-builder cargo build --release --locked
  echo "==> [Sync] Compiling baseline platform capability provider inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/platform-capabilities appmage-shell-builder cargo build --release --locked
  echo "==> [Sync] Compiling appmage-streamd inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/appmage-streamd appmage-shell-builder cargo build --release --locked
  echo "==> [Sync] Compiling appmage-meshd inside Docker..."
  docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/mesh/meshd appmage-shell-builder cargo build --release --locked --target-dir /workspace/subsystems/mesh/target
  echo "==> [Sync] Compiling native SPICE viewer inside Docker..."
  "$ROOT_DIR/scripts/build-spice-viewer.sh"
else
  echo "==> [Sync] Skipping compilation..."
fi

# Stop guest services before copying files to release locks
if [ "$NO_RESTART" -ne 1 ] && [ "$APP_ONLY" -ne 1 ]; then
  echo "==> [Sync] Stopping guest services to release file locks..."
  # greetd owns the active PAM/logind session. Stopping it while a desktop is
  # logged in tears down Wayfire and returns an unattended development VM to
  # the login screen. The shell binary is the file whose lock matters here,
  # so stop only that user unit when a desktop session is alive. Leave the
  # greeter-owned path unchanged for pre-login synchronization.
  if [[ "$RESTART_SESSION" -eq 1 ]]; then
    echo "      Explicitly restarting the complete greetd/login session."
    "${ssh_base[@]}" "systemctl stop greetd 2>/dev/null || true"
  elif "${ssh_base[@]}" "bash -s" <<'EOF'
set -euo pipefail
found=0
while read -r uid user _rest; do
  [[ "$uid" =~ ^[0-9]+$ ]] || continue
  [[ -n "$user" ]] || continue
  if timeout 8s systemctl --user -M "${user}@" is-active appmage-desktop-shell.service >/dev/null 2>&1; then
    echo "      Preserving active desktop session for ${user} (UID ${uid})."
    timeout 15s systemctl --user -M "${user}@" stop appmage-desktop-shell.service
    found=1
  fi
done < <(loginctl list-users --no-legend)
[[ "$found" -eq 1 ]]
EOF
  then
    :
  else
    "${ssh_base[@]}" "systemctl stop greetd 2>/dev/null || true"
  fi
  "${ssh_base[@]}" "systemctl stop web-runtime.service 2>/dev/null || true"
  "${ssh_base[@]}" "systemctl stop user-session-gateway.service 2>/dev/null || true"
  "${ssh_base[@]}" "systemctl stop appmage-framework-desktop.service 2>/dev/null || true"
fi

# 1. Sync configurations if not skipped
if [ "$SKIP_CONFIGS" -ne 1 ]; then
  echo "==> [Sync] Copying host wayfire configuration directly to the active guest user and skeleton..."
  f="mkosi.extra/etc/skel/.config/wayfire.ini"
  guest="/home/appmage/.config/wayfire.ini"
  # Only copy to active user if they are logged in and it does not already exist
  if "${ssh_base[@]}" "mountpoint -q /home/appmage"; then
    "${ssh_base[@]}" "mkdir -p /home/appmage/.config"
    if "${ssh_base[@]}" "[ ! -f \"$guest\" ]"; then
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$f" "$VM_SSH_USER@$VM_SSH_HOST:$guest" && echo "      Synced config: $f -> $guest"
      "${ssh_base[@]}" "chown appmage:appmage $guest"
    else
      echo "      Skipped overwriting existing active user config: $guest"
    fi
  else
    echo "      User appmage is not logged in (home not mounted); skipping direct config sync to /home/appmage."
  fi
  # The real build (scripts/generate-etc-factory.py) stages the ENTIRE
  # assembled /etc as factory data with one bulk copytree + a manifest walk
  # covering everything -- nothing to individually enumerate, nothing to
  # forget. This used to instead hand-list one scp per file, which meant a
  # brand-new file under mkosi.extra/etc/ would appear correctly in a real
  # image build but silently NOT sync live via `just sync` unless someone
  # remembered to also add a line here -- a real, undocumented two-places
  # trap (found live 2026-08-16). Bulk rsync of the whole tree instead,
  # matching the real build's own approach exactly: edit the source once,
  # under mkosi.extra/etc/, and both paths pick it up with no second step.
  # NOT --delete: the real build's factory tree is a copy of the FULL
  # assembled /etc, including default files installed by packages (greetd's
  # own /etc/pam.d/greetd, for instance -- confirmed live 2026-08-16: it was
  # never part of mkosi.extra/etc at all, only shipped by the greetd
  # package, and --delete here wiped it out of the guest's factory tree,
  # breaking greetd entirely with "PAM 'greetd' service missing"). Dev sync
  # only has our own mkosi.extra/etc overrides available locally, never the
  # full package-assembled tree, so it must only add/update from that
  # source and leave any pre-existing package-origin factory content alone.
  echo "==> [Sync] Staging the mkosi.extra/etc tree as factory data..."
  "${ssh_base[@]}" "mkdir -p /usr/share/factory/etc"
  rsync -az --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    mkosi.extra/etc/ "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/factory/etc/"
  # A development image made before root signed in with the key only gets that rule too.
  if "${ssh_base[@]}" "test -e /usr/lib/appmage/development-mode && test -e /usr/share/factory/etc/ssh/sshd_config.d/permit-root.conf"; then
    "${ssh_base[@]}" "cat > /usr/share/factory/etc/ssh/sshd_config.d/permit-root.conf" < mkosi.profiles/dev/mkosi.extra/etc/ssh/sshd_config.d/permit-root.conf
  fi

  # WirePlumber's own policy scripts and settings (/usr/share, so not part of the /etc tree).
  # A session reads them when its WirePlumber starts.
  rsync -az --no-owner --no-group --chown=root:root \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    mkosi.extra/usr/share/wireplumber/ "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/wireplumber/"

  # Runtime-facing agent docs (project/docs/ai-agent/) -- a real path, not staged
  # factory/skel data, so this one syncs directly. See build-os.sh's matching step
  # for why these are shipped at all (source-repo-only project/docs/architecture/
  # never reaches an installed system; this folder is the one that does).
  sync_agent_platform_assets
fi

copy_tree() {
  local src="$1"
  local dest="$2"
  shift 2

  if [ ! -d "$src" ]; then
    echo "Missing source directory: $src" >&2
    exit 1
  fi

  # Ensure destination exists
  "${ssh_base[@]}" "mkdir -p '$dest'"

  # Use rsync for incremental sync
  rsync -avz --delete \
    -e "ssh -i '$VM_SSH_KEY' -o BatchMode=yes -p '$VM_SSH_PORT' -o ControlMaster=auto -o ControlPersist=10m -o ControlPath='$VM_SSH_CONTROL_DIR/%C' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" \
    "$@" \
    "$src/" "$VM_SSH_USER@$VM_SSH_HOST:$dest/"
}

if [ "$APP_ONLY" -ne 1 ]; then
  # Ensure destination directories exist
  "${ssh_base[@]}" "mkdir -p /usr/share/appmage/web-runtime/apps"

  # 3. Copy compiled shell, pty-helper and Bun binaries if compile wasn't skipped and target exists
  if [ "$SKIP_COMPILE" -ne 1 ]; then
    echo "==> [Sync] Deploying native Rust shell binary to /usr/bin/shell..."
    sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null subsystems/web-runtime/shell/target/release/shell "$VM_SSH_USER@$VM_SSH_HOST:/usr/bin/shell.new"
    "${ssh_base[@]}" "chmod 0755 /usr/bin/shell.new && mv -f /usr/bin/shell.new /usr/bin/shell"

    echo "==> [Sync] Deploying native Rust appmage-wakeword-server to /usr/bin/appmage-wakeword-server..."
    sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null subsystems/web-runtime/wakeword-server/target/release/appmage-wakeword-server "$VM_SSH_USER@$VM_SSH_HOST:/usr/bin/appmage-wakeword-server.new"
    "${ssh_base[@]}" "chmod 0755 /usr/bin/appmage-wakeword-server.new && mv -f /usr/bin/appmage-wakeword-server.new /usr/bin/appmage-wakeword-server"

    # Transfer only this runner's generated files through the existing instance transport.
    tar -C "$speech_tree" -cf - usr | "${ssh_base[@]}" "tar --no-same-owner --no-overwrite-dir -xf - -C /"
    rm -rf -- "$speech_tree"

    echo "==> [Sync] Deploying native Rust pty-helper binary to /usr/bin/appmage-pty-helper..."
    sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null subsystems/web-runtime/pty-helper/target/release/appmage-pty-helper "$VM_SSH_USER@$VM_SSH_HOST:/usr/bin/appmage-pty-helper.new"
    "${ssh_base[@]}" "chmod 0755 /usr/bin/appmage-pty-helper.new && mv -f /usr/bin/appmage-pty-helper.new /usr/bin/appmage-pty-helper"
  fi

  echo "==> [Sync] Deploying AppMage remote session worker..."
  "${ssh_base[@]}" "mkdir -p /usr/lib/appmage/remote-sessiond"
  copy_tree "$ROOT_DIR/subsystems/web-runtime/remote-sessiond" "/usr/lib/appmage/remote-sessiond" \
    --exclude __pycache__ \
    --exclude '*.pyc'
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/mkosi.extra/usr/bin/appmage-remote-sessiond" "$VM_SSH_USER@$VM_SSH_HOST:/usr/bin/appmage-remote-sessiond"
  "${ssh_base[@]}" "chmod 0755 /usr/bin/appmage-remote-sessiond"

  echo "==> [Sync] Deploying the AppMageOS app wrappers and desktop entries..."
  for file in appmage-terminal appmage-calculator appmage-task-manager appmage-text-editor appmage-writer appmage-calc appmage-impress appmage-draw appmage-office appmage-photos appmage-media appmage-machines appmage-spice-viewer os-app-launch; do
    if [ -f "$ROOT_DIR/mkosi.extra/usr/bin/$file" ]; then
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        "$ROOT_DIR/mkosi.extra/usr/bin/$file" "$VM_SSH_USER@$VM_SSH_HOST:/usr/bin/$file"
      "${ssh_base[@]}" "chmod 0755 /usr/bin/$file"
    fi
  done

  for file in org.appmage.Terminal.desktop org.appmage.Calculator.desktop org.appmage.TaskManager.desktop org.appmage.TextEditor.desktop org.appmage.Writer.desktop org.appmage.Calc.desktop org.appmage.Impress.desktop org.appmage.Draw.desktop org.appmage.Photos.desktop org.appmage.Contacts.desktop org.appmage.Calendar.desktop org.appmage.Mail.desktop org.appmage.Chat.desktop org.appmage.Media.desktop org.appmage.Settings.desktop org.appmage.Machines.desktop org.appmage.Camera.desktop org.appmage.Scanner.desktop org.appmage.Phone.desktop org.appmage.Browser.desktop org.appmage.Files.desktop org.appmage.AppCenter.desktop org.appmage.Office.desktop org.appmage.Help.desktop; do
    if [ -f "$ROOT_DIR/mkosi.extra/usr/share/applications/$file" ]; then
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        "$ROOT_DIR/mkosi.extra/usr/share/applications/$file" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/applications/$file"
      "${ssh_base[@]}" "chmod 0644 /usr/share/applications/$file"
    fi
  done

  echo "==> [Sync] Deploying SVG icons to guest..."
  "${ssh_base[@]}" "mkdir -p /usr/share/icons/hicolor/scalable/apps/"
  for icon in appmage-writer.svg appmage-calc.svg appmage-impress.svg appmage-draw.svg appmage-photos.svg appmage-texteditor.svg appmage-settings.svg appmage-terminal.svg appmage-taskmanager.svg appmage-screenshot.svg appmage-wallet.svg appmage-calculator.svg appmage-appcenter.svg appmage-browser.svg appmage-contacts.svg appmage-calendar.svg appmage-mail.svg appmage-chat.svg appmage-media.svg appmage-office.svg appmage-scanner.svg appmage-camera.svg appmage-home.svg appmage-trash.svg appmage-installer.svg appmage-help.svg; do
    if [ -f "$ROOT_DIR/mkosi.extra/usr/share/icons/hicolor/scalable/apps/$icon" ]; then
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        "$ROOT_DIR/mkosi.extra/usr/share/icons/hicolor/scalable/apps/$icon" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/icons/hicolor/scalable/apps/$icon"
    fi
  done
  "${ssh_base[@]}" "gtk-update-icon-cache -f -t /usr/share/icons/hicolor 2>/dev/null || true"

  # logind sets the brightness for the person at the screen; an earlier sync left this rule behind.
  "${ssh_base[@]}" "rm -f /etc/udev/rules.d/90-backlight.rules /usr/lib/udev/rules.d/90-backlight.rules && udevadm control --reload 2>/dev/null || true"

  if [ -f "/tmp/bun-extracted/bun-linux-x64/bun" ]; then
    echo "==> [Sync] Deploying Bun binary to /usr/bin/bun..."
    sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null /tmp/bun-extracted/bun-linux-x64/bun "$VM_SSH_USER@$VM_SSH_HOST:/usr/bin/bun"
  fi

  # Unconditionally guarantee executable permissions on key runtime binaries
  echo "==> [Sync] Deploying D-Bus daemon and session wrapper, and ensuring executable permissions..."
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null mkosi.extra/usr/share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py "$VM_SSH_USER@$VM_SSH_HOST:/usr/local/bin/appmage-dbus-daemon.py"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null mkosi.extra/usr/local/bin/appmage-start-session "$VM_SSH_USER@$VM_SSH_HOST:/usr/local/bin/appmage-start-session"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null mkosi.extra/usr/local/bin/appmage-live-session "$VM_SSH_USER@$VM_SSH_HOST:/usr/local/bin/appmage-live-session"
  "${ssh_base[@]}" "chmod +x /usr/bin/shell /usr/bin/appmage-pty-helper /usr/bin/bun /usr/local/bin/appmage-dbus-daemon.py /usr/local/bin/appmage-start-session /usr/local/bin/appmage-live-session 2>/dev/null || true"

  echo "==> [Sync] Deploying hicolor PNG app icons to guest..."
  "${ssh_base[@]}" "mkdir -p /usr/share/icons/hicolor/256x256/apps/"
  for icon in appmage-installer.png; do
    if [ -f "$ROOT_DIR/mkosi.extra/usr/share/icons/hicolor/256x256/apps/$icon" ]; then
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        "$ROOT_DIR/mkosi.extra/usr/share/icons/hicolor/256x256/apps/$icon" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/icons/hicolor/256x256/apps/$icon"
    fi
  done

  # 3c. Copy AppMageOS logo to guest for bootloader display
  echo "==> [Sync] Deploying AppMageOS logo to guest..."
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$ROOT_DIR/logo.png" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/appmage/logo.png"
fi

echo "==> [Sync] Copying machine remote-access agent to $GUEST_APPS/machine-agent..."
copy_tree "$ROOT_DIR/subsystems/web-runtime/apps/machine-agent" "$GUEST_APPS/machine-agent"

echo "==> [Sync] Copying sandboxed WhatsApp bridge to $GUEST_APPS/whatsapp-bridge..."
copy_tree "$ROOT_DIR/subsystems/web-runtime/apps/whatsapp-bridge" "$GUEST_APPS/whatsapp-bridge"

# Experience Runtime host assets (Babylon bundle, SDK, reusable library, default
# project template). ExperienceRuntimeService reads them from this fixed path;
# neither the image build nor sync installed them before 2026-10-03 (they only
# existed on hardware instances where they had been copied by hand).
echo "==> [Sync] Copying Experience Runtime assets to $GUEST_BASE/experience-host/assets..."
copy_tree "$ROOT_DIR/subsystems/web-runtime/experience-host/assets" "$GUEST_BASE/experience-host/assets"

# App-only sync explicitly covers backend service/RPC changes. Keep the
# runtime source current on that fast path; only system units and dependency
# materialization belong to the full-sync branch below.
echo "==> [Sync] Copying manifest-derived application and SDK packages..."
for package_path in "$APP_PACKAGES_STAGE"/packages/*; do
  [[ -d "$package_path" ]] || continue
  copy_tree "$package_path" "$GUEST_BASE/web-runtime/packages/$(basename "$package_path")" --chown=root:root
done
for package_path in "$APP_PACKAGES_STAGE"/apps/*; do
  [[ -d "$package_path" ]] || continue
  copy_tree "$package_path" "$GUEST_APPS/$(basename "$package_path")" --chown=root:root
done

echo "==> [Sync] Copying user session runtime to $GUEST_OS_CORE..."
copy_tree "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server" "$GUEST_OS_CORE" \
  --exclude node_modules \
  --exclude .ab

# Development sync uses the same ignored dev credential input as a dev image
# build. Release credentials are never eligible for a VM sync.
if [[ -f "$ONLINE_ACCOUNTS_SECRET" ]]; then
  echo "==> [Sync] Provisioning development Online Accounts credentials..."
  "${ssh_base[@]}" "install -d -m 0700 /etc/appmage"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    "$ONLINE_ACCOUNTS_SECRET" "$VM_SSH_USER@$VM_SSH_HOST:/etc/appmage/online-accounts.env"
  "${ssh_base[@]}" "chown root:root /etc/appmage/online-accounts.env && chmod 0600 /etc/appmage/online-accounts.env"
else
  echo "==> [Sync] Online Accounts credentials absent; populate .secrets/online-accounts.env to enable OAuth." >&2
fi

if [ "$APP_ONLY" -ne 1 ]; then
  echo "==> [Sync] Copying narrow OS runtime and lifecycle units..."
  "${ssh_base[@]}" "mkdir -p /usr/lib/appmage /usr/lib/systemd/system /usr/lib/sysusers.d /usr/lib/tmpfiles.d /usr/lib/user-tmpfiles.d"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/scripts/ensure-runtime-key.sh" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/appmage/ensure-runtime-key"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/scripts/ensure-session-secret.sh" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/appmage/ensure-session-secret"
  

  for unit in user-session-gateway.service user-session-runtime-key.service user-session-server@.service appmage-home-data@.service; do
    sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
      "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/$unit" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/system/$unit"
  done
  "${ssh_base[@]}" "mkdir -p /usr/lib/systemd/system/user@.service.d /usr/lib/systemd/user /usr/share/dbus-1/services"
  # Root signs in without a session server of its own (an image file: mkosi.extra).
  "${ssh_base[@]}" "ln -sfn /dev/null /usr/lib/systemd/system/user-session-server@0.service"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/50-appmage-session.conf" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/system/user@.service.d/50-appmage-session.conf"
  "${ssh_base[@]}" "mkdir -p /usr/lib/systemd/user-environment-generators /run/appmage/user-dirs /var/lib/appmage/home-data && install -d -m 0700 /var/lib/appmage/home-data-migrated"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/60-appmage-user-dirs.user-env-generator" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/user-environment-generators/60-appmage-user-dirs"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/61-appmage-flatpak-exports.user-env-generator" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/user-environment-generators/61-appmage-flatpak-exports"
  "${ssh_base[@]}" "chmod 0755 /usr/lib/systemd/user-environment-generators/60-appmage-user-dirs /usr/lib/systemd/user-environment-generators/61-appmage-flatpak-exports"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/appmage-desktop-shell.service" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/user/appmage-desktop-shell.service"
  # TASK-189 Phase 5: the Browser's own unit and the environment drop-in it shares with the desktop shell.
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/appmage-browser.service" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/user/appmage-browser.service"
  for unit in appmage-desktop-shell.service appmage-browser.service; do
    "${ssh_base[@]}" "mkdir -p /usr/lib/systemd/user/$unit.d"
    sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
      "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/appmage-web-shell.conf" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/user/$unit.d/50-appmage-web-shell.conf"
  done
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/appmage-session-agent.service" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/user/appmage-session-agent.service"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/appmage-session-services.service" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/user/appmage-session-services.service"
  echo "==> [Sync] Building and deploying the baresip AppMage media module..."
  "$ROOT_DIR/scripts/build-voip-module.sh"
  "${ssh_base[@]}" "mkdir -p /usr/lib/baresip/modules"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/appmage-voip.service" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/systemd/user/appmage-voip.service"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/.runtime/build/voip/appmage_voip.so" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/baresip/modules/appmage_voip.so"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/org.freedesktop.secrets.service" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/dbus-1/services/org.freedesktop.secrets.service"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/user-session-gateway.sysusers.conf" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/sysusers.d/user-session-gateway.conf"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    "$ROOT_DIR/mkosi.extra/usr/lib/sysusers.d/appmage-greeter-network.conf" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/sysusers.d/appmage-greeter-network.conf"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/user-session-runtime.tmpfiles.conf" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/tmpfiles.d/appmage-runtime.conf"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/obsolete-user-units.tmpfiles.conf" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/user-tmpfiles.d/appmage-obsolete-user-units.conf"
  "${ssh_base[@]}" "systemctl --user -M appmage@ disable --now appmage-wallpaper.timer 2>/dev/null || true; systemctl --user -M appmage@ reset-failed appmage-wallpaper.service 2>/dev/null || true; runuser -u appmage -- systemd-tmpfiles --user --remove /usr/lib/user-tmpfiles.d/appmage-obsolete-user-units.conf || true; systemctl --user -M appmage@ daemon-reload 2>/dev/null || true"
  "${ssh_base[@]}" "chmod 0755 /usr/lib/appmage/ensure-runtime-key /usr/lib/appmage/ensure-session-secret && systemd-sysusers /usr/lib/sysusers.d/user-session-gateway.conf /usr/lib/sysusers.d/appmage-greeter-network.conf && systemd-tmpfiles --create /usr/lib/tmpfiles.d/appmage-runtime.conf && { chown -R user-session-gateway:user-session-gateway /run/appmage/session-capabilities; for secret in /run/appmage/session-secrets/*; do [ -e \"\$secret\" ] && /usr/lib/appmage/ensure-session-secret \"\${secret##*/}\"; done; true; } && systemctl daemon-reload && (systemctl disable --now appmage-app-host@1000 appmage-app-host@.service appmage-gateway.service 2>/dev/null || true) && (rm -f /usr/lib/systemd/system/appmage-app-host@.service /etc/systemd/system/user@.service.wants/appmage-app-host@.service /usr/lib/systemd/system/appmage-gateway.service 2>/dev/null || true)"

  echo "==> [Sync] Deploying privileged subsystem mechanism and policy..."
  mkdir -p "$ROOT_DIR/.runtime/build"
  if [ -z "$PREBUILT" ]; then
  docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace appmage-shell-builder \
    cc -O2 -Wall -Wextra -Werror subsystems/web-runtime/remote-sessiond/pam_session.c \
    -o .runtime/build/appmage-remote-pam-session -lpam
  docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace appmage-shell-builder \
    scripts/build-remote-input.sh .runtime/build/appmage-remote-inputd
  docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT_DIR":/workspace $OPT_DATA_MOUNT -w /workspace appmage-shell-builder \
    scripts/build-remote-capture-poc.sh
  fi
  # appmage-meshd is copied below like the other binaries, but nothing else restarts it: a
  # running meshd kept the old binary until a reboot (found on a test laptop, 2026-12-16). Note the
  # installed binary's hash now; after the copy, a changed binary restarts a running meshd.
  meshd_before="$("${ssh_base[@]}" "sha256sum /usr/bin/appmage-meshd 2>/dev/null | cut -d' ' -f1" || true)"
  "${ssh_base[@]}" "mkdir -p /usr/lib/appmage/appmage_dbus_server /usr/lib/appmage/appmage_disk_server /usr/lib/systemd/system /usr/lib/sysusers.d /usr/lib/modules-load.d /usr/share/dbus-1/system.d /usr/share/polkit-1/actions /usr/share/polkit-1/rules.d /usr/share/factory/etc/pam.d /usr/share/appmage/web-runtime/apps/machine-agent /usr/bin /usr/lib/gstreamer-1.0 /usr/lib/wayfire /usr/lib/systemd/user /usr/lib/tmpfiles.d"
  for mapping in \
    "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py:/usr/lib/appmage/appmage-dbus-server.py" \
    "mkosi.extra/usr/lib/appmage/appmage-file-entry.py:/usr/lib/appmage/appmage-file-entry.py" \
    "mkosi.extra/usr/lib/appmage/appmage-archive-entry.py:/usr/lib/appmage/appmage-archive-entry.py" \
    "mkosi.extra/usr/lib/appmage/appmage_process_identity.py:/usr/lib/appmage/appmage_process_identity.py" \
    "mkosi.extra/usr/lib/appmage/appmage_logging.py:/usr/lib/appmage/appmage_logging.py" \
    "mkosi.extra/usr/lib/appmage/appmage-login-record:/usr/lib/appmage/appmage-login-record" \
    "mkosi.extra/usr/lib/systemd/system/systemd-homed.service.d/10-appmage-restart.conf:/usr/lib/systemd/system/systemd-homed.service.d/10-appmage-restart.conf" \
    "mkosi.extra/usr/lib/systemd/system/systemd-nsresourced.socket.d/50-appmage-not-at-every-name-lookup.conf:/usr/lib/systemd/system/systemd-nsresourced.socket.d/50-appmage-not-at-every-name-lookup.conf" \
    "mkosi.extra/usr/lib/systemd/system/service.d/10-appmage-journal-level.conf:/usr/lib/systemd/system/service.d/10-appmage-journal-level.conf" \
    "mkosi.extra/usr/lib/systemd/user/service.d/10-appmage-journal-level.conf:/usr/lib/systemd/user/service.d/10-appmage-journal-level.conf" \
    "mkosi.extra/etc/systemd/journald.conf.d/20-appmage-persistent.conf:/usr/share/factory/etc/systemd/journald.conf.d/20-appmage-persistent.conf" \
    "mkosi.profiles/dev/mkosi.extra/etc/systemd/journald.conf.d/30-appmage-dev-verbose.conf:/usr/share/factory/etc/systemd/journald.conf.d/30-appmage-dev-verbose.conf" \
    "mkosi.extra/etc/pam.d/greetd:/usr/share/factory/etc/pam.d/greetd" \
    "mkosi.extra/etc/pam.d/appmage-remote:/usr/share/factory/etc/pam.d/appmage-remote" \
    "mkosi.extra/usr/lib/appmage/appmage_user_dirs.py:/usr/lib/appmage/appmage_user_dirs.py" \
    "mkosi.extra/usr/lib/appmage/appmage-user-dirs:/usr/lib/appmage/appmage-user-dirs" \
    "mkosi.extra/usr/lib/appmage/appmage_machines_owner.py:/usr/lib/appmage/appmage_machines_owner.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/ai_policy.py:/usr/lib/appmage/appmage_dbus_server/ai_policy.py" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-ai-agent.conf:/usr/lib/tmpfiles.d/appmage-ai-agent.conf" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/__init__.py:/usr/lib/appmage/appmage_dbus_server/__init__.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/auth.py:/usr/lib/appmage/appmage_dbus_server/auth.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/record_files.py:/usr/lib/appmage/appmage_dbus_server/record_files.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/signed_artifacts.py:/usr/lib/appmage/appmage_dbus_server/signed_artifacts.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/subsystems.py:/usr/lib/appmage/appmage_dbus_server/subsystems.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/extension_use.py:/usr/lib/appmage/appmage_dbus_server/extension_use.py" \
    "mkosi.extra/usr/lib/systemd/system-preset/20-appmage-runtime.preset:/usr/lib/systemd/system-preset/20-appmage-runtime.preset" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/android_box.py:/usr/lib/appmage/appmage_dbus_server/android_box.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/android_storage.py:/usr/lib/appmage/appmage_dbus_server/android_storage.py" \
    "mkosi.extra/usr/lib/appmage/appmage-android-box:/usr/lib/appmage/appmage-android-box" \
    "mkosi.extra/usr/lib/appmage/android_box_images.py:/usr/lib/appmage/android_box_images.py" \
    "mkosi.extra/usr/lib/appmage/android_camera_nodes.py:/usr/lib/appmage/android_camera_nodes.py" \
    "mkosi.extra/usr/lib/appmage/configure_waydroid_cfg.py:/usr/lib/appmage/configure_waydroid_cfg.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_control.py:/usr/lib/appmage/appmage_dbus_server/system_control.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/needed_processes.py:/usr/lib/appmage/appmage_dbus_server/needed_processes.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_config.py:/usr/lib/appmage/appmage_dbus_server/system_config.py" \
    "mkosi.extra/usr/lib/appmage/ensure-default-homed-user:/usr/lib/appmage/ensure-default-homed-user" \
    "mkosi.extra/usr/lib/appmage/appmage-userctl:/usr/lib/appmage/appmage-userctl" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/account_storage.py:/usr/lib/appmage/appmage_dbus_server/account_storage.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/administrators.py:/usr/lib/appmage/appmage_dbus_server/administrators.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/account_fs.py:/usr/lib/appmage/appmage_dbus_server/account_fs.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/account_journal.py:/usr/lib/appmage/appmage_dbus_server/account_journal.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/account_runtime.py:/usr/lib/appmage/appmage_dbus_server/account_runtime.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/account_erase.py:/usr/lib/appmage/appmage_dbus_server/account_erase.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/agent_jobs.py:/usr/lib/appmage/appmage_dbus_server/agent_jobs.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/authorization.py:/usr/lib/appmage/appmage_dbus_server/authorization.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/clock.py:/usr/lib/appmage/appmage_dbus_server/clock.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/power_mode.py:/usr/lib/appmage/appmage_dbus_server/power_mode.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/polkit.py:/usr/lib/appmage/appmage_dbus_server/polkit.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/password_check.py:/usr/lib/appmage/appmage_dbus_server/password_check.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/people_sessions.py:/usr/lib/appmage/appmage_dbus_server/people_sessions.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/elevation.py:/usr/lib/appmage/appmage_dbus_server/elevation.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/users.py:/usr/lib/appmage/appmage_dbus_server/users.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/recovery_key.py:/usr/lib/appmage/appmage_dbus_server/recovery_key.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/disk_protection.py:/usr/lib/appmage/appmage_dbus_server/disk_protection.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/home_quota.py:/usr/lib/appmage/appmage_dbus_server/home_quota.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/machine_agent.py:/usr/lib/appmage/appmage_dbus_server/machine_agent.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/network.py:/usr/lib/appmage/appmage_dbus_server/network.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/platform.py:/usr/lib/appmage/appmage_dbus_server/platform.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/connectivity.py:/usr/lib/appmage/appmage_dbus_server/connectivity.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/jobs.py:/usr/lib/appmage/appmage_dbus_server/jobs.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/owner_identity.py:/usr/lib/appmage/appmage_dbus_server/owner_identity.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/account_groups.py:/usr/lib/appmage/appmage_dbus_server/account_groups.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/homed_record.py:/usr/lib/appmage/appmage_dbus_server/homed_record.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/account_identity_upgrade.py:/usr/lib/appmage/appmage_dbus_server/account_identity_upgrade.py" \
    "mkosi.extra/usr/lib/appmage/appmage-account-identity-upgrade:/usr/lib/appmage/appmage-account-identity-upgrade" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/disks.py:/usr/lib/appmage/appmage_dbus_server/disks.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/cache_admin.py:/usr/lib/appmage/appmage_dbus_server/cache_admin.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/interactions.py:/usr/lib/appmage/appmage_dbus_server/interactions.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/lanes.py:/usr/lib/appmage/appmage_dbus_server/lanes.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/firewall.py:/usr/lib/appmage/appmage_dbus_server/firewall.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/machines_network.py:/usr/lib/appmage/appmage_dbus_server/machines_network.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/own_images.py:/usr/lib/appmage/appmage_dbus_server/own_images.py" \
    "mkosi.extra/usr/share/polkit-1/rules.d/36-appmage-own-image.rules:/usr/share/polkit-1/rules.d/36-appmage-own-image.rules" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_update.py:/usr/lib/appmage/appmage_dbus_server/system_update.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/download_manager.py:/usr/lib/appmage/appmage_dbus_server/download_manager.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_mode.py:/usr/lib/appmage/appmage_dbus_server/system_mode.py" \
    "mkosi.extra/usr/lib/appmage/appmage-download-worker:/usr/lib/appmage/appmage-download-worker" \
    "mkosi.extra/usr/lib/systemd/system/appmage-download-worker@.service:/usr/lib/systemd/system/appmage-download-worker@.service" \
    "mkosi.extra/usr/lib/appmage/appmage_disk_server/__init__.py:/usr/lib/appmage/appmage_disk_server/__init__.py" \
    "mkosi.extra/usr/lib/appmage/appmage_disk_server/worker_handlers.py:/usr/lib/appmage/appmage_disk_server/worker_handlers.py" \
    "mkosi.extra/usr/lib/appmage/appmage-firewall-apply:/usr/lib/appmage/appmage-firewall-apply" \
    "mkosi.extra/usr/lib/appmage/box-network/pasta:/usr/lib/appmage/box-network/pasta" \
    "mkosi.extra/usr/lib/appmage/box-network/containers.conf:/usr/lib/appmage/box-network/containers.conf" \
    "mkosi.extra/usr/lib/appmage/appmage_security_server/__init__.py:/usr/lib/appmage/appmage_security_server/__init__.py" \
    "mkosi.extra/usr/lib/appmage/appmage_security_server/security.py:/usr/lib/appmage/appmage_security_server/security.py" \
    "mkosi.extra/usr/lib/appmage/appmage_security_server/box_scan.py:/usr/lib/appmage/appmage_security_server/box_scan.py" \
    "mkosi.extra/usr/lib/appmage/appmage_security_server/worker_handlers.py:/usr/lib/appmage/appmage_security_server/worker_handlers.py" \
    "mkosi.extra/usr/lib/appmage/security/clamd.conf:/usr/lib/appmage/security/clamd.conf" \
    "mkosi.extra/usr/lib/appmage/appmage-security-seed-signatures:/usr/lib/appmage/appmage-security-seed-signatures" \
    "mkosi.extra/usr/lib/systemd/system/appmage-security-signature-seed.service:/usr/lib/systemd/system/appmage-security-signature-seed.service" \
    "mkosi.extra/usr/lib/systemd/system/clamav-daemon.service.d/10-appmage-security.conf:/usr/lib/systemd/system/clamav-daemon.service.d/10-appmage-security.conf" \
    "mkosi.extra/usr/lib/systemd/system/appmage-security-signatures.service:/usr/lib/systemd/system/appmage-security-signatures.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-security-signatures.timer:/usr/lib/systemd/system/appmage-security-signatures.timer" \
    "mkosi.extra/usr/lib/systemd/system/appmage-security-signatures-scheduled.service:/usr/lib/systemd/system/appmage-security-signatures-scheduled.service" \
    "mkosi.extra/usr/lib/appmage/appmage-security-signatures-scheduled:/usr/lib/appmage/appmage-security-signatures-scheduled" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/remote_sessions.py:/usr/lib/appmage/appmage_dbus_server/remote_sessions.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/trial_desktop.py:/usr/lib/appmage/appmage_dbus_server/trial_desktop.py" \
    "mkosi.extra/usr/lib/appmage/appmage-trial-desktop:/usr/lib/appmage/appmage-trial-desktop" \
    "mkosi.extra/usr/lib/systemd/system/appmage-trial-desktop@.service:/usr/lib/systemd/system/appmage-trial-desktop@.service" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/remote_state.py:/usr/lib/appmage/appmage_dbus_server/remote_state.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/remote_login.py:/usr/lib/appmage/appmage_dbus_server/remote_login.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/printers.py:/usr/lib/appmage/appmage_dbus_server/printers.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/sign_in_scale.py:/usr/lib/appmage/appmage_dbus_server/sign_in_scale.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/removable_media.py:/usr/lib/appmage/appmage_dbus_server/removable_media.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/removable_media_end.py:/usr/lib/appmage/appmage_dbus_server/removable_media_end.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/login_screen.py:/usr/lib/appmage/appmage_dbus_server/login_screen.py" \
    "mkosi.extra/usr/lib/appmage/appmage_modes.py:/usr/lib/appmage/appmage_modes.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/sign_in_photos.py:/usr/lib/appmage/appmage_dbus_server/sign_in_photos.py" \
    "mkosi.extra/usr/lib/appmage/appmage_sign_in_scale.py:/usr/lib/appmage/appmage_sign_in_scale.py" \
    "mkosi.extra/usr/lib/appmage/appmage_keyboard.py:/usr/lib/appmage/appmage_keyboard.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/monitor_brightness.py:/usr/lib/appmage/appmage_dbus_server/monitor_brightness.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/mesh.py:/usr/lib/appmage/appmage_dbus_server/mesh.py" \
    "subsystems/mesh/target/release/appmage-meshd:/usr/bin/appmage-meshd" \
    "mkosi.extra/usr/lib/systemd/system/appmage-meshd.service:/usr/lib/systemd/system/appmage-meshd.service" \
    "mkosi.extra/usr/lib/systemd/system-preset/20-appmage-mesh.preset:/usr/lib/systemd/system-preset/20-appmage-mesh.preset" \
    "mkosi.extra/usr/lib/systemd/system/appmage-box-capacity.socket:/usr/lib/systemd/system/appmage-box-capacity.socket" \
    "mkosi.extra/usr/lib/systemd/system/appmage-box-capacity.service:/usr/lib/systemd/system/appmage-box-capacity.service" \
    "mkosi.extra/usr/lib/sysusers.d/appmage-mesh.conf:/usr/lib/sysusers.d/appmage-mesh.conf" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/app_images.py:/usr/lib/appmage/appmage_dbus_server/app_images.py" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/shared_app_storage.py:/usr/lib/appmage/appmage_dbus_server/shared_app_storage.py" \
    "mkosi.extra/usr/lib/appmage/appmage-home-layout:/usr/lib/appmage/appmage-home-layout" \
    "mkosi.extra/usr/lib/appmage/appmage_nocow_stores.py:/usr/lib/appmage/appmage_nocow_stores.py" \
    "mkosi.extra/usr/share/appmage/shared-app-storage.json:/usr/share/appmage/shared-app-storage.json" \
    "mkosi.extra/usr/share/pipewire/client.conf.d/60-appmage-camera-target.conf:/usr/share/pipewire/client.conf.d/60-appmage-camera-target.conf" \
    "mkosi.extra/usr/lib/appmage/appmage_dbus_server/agent_commands.py:/usr/lib/appmage/appmage_dbus_server/agent_commands.py" \
    "mkosi.extra/usr/lib/appmage/appmage-agent-root-wait:/usr/lib/appmage/appmage-agent-root-wait" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/__init__.py:/usr/lib/appmage/appmage_storage_server/__init__.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/accounts.py:/usr/lib/appmage/appmage_storage_server/accounts.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/backup.py:/usr/lib/appmage/appmage_storage_server/backup.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/drives.py:/usr/lib/appmage/appmage_storage_server/drives.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/drive_uploads.py:/usr/lib/appmage/appmage_storage_server/drive_uploads.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/home_sync.py:/usr/lib/appmage/appmage_storage_server/home_sync.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/providers.py:/usr/lib/appmage/appmage_storage_server/providers.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/account_identity.py:/usr/lib/appmage/appmage_storage_server/account_identity.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/scheduler.py:/usr/lib/appmage/appmage_storage_server/scheduler.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/schemas.py:/usr/lib/appmage/appmage_storage_server/schemas.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/secrets.py:/usr/lib/appmage/appmage_storage_server/secrets.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/app_content.py:/usr/lib/appmage/appmage_storage_server/app_content.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/store.py:/usr/lib/appmage/appmage_storage_server/store.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/sync.py:/usr/lib/appmage/appmage_storage_server/sync.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/tool_unit.py:/usr/lib/appmage/appmage_storage_server/tool_unit.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/shared_store.py:/usr/lib/appmage/appmage_storage_server/shared_store.py" \
    "mkosi.extra/usr/lib/appmage/ai-models.json:/usr/lib/appmage/ai-models.json" \
    "mkosi.extra/usr/lib/appmage/appmage-shared-store-check:/usr/lib/appmage/appmage-shared-store-check" \
    "mkosi.extra/usr/lib/systemd/system/appmage-shared-store-check.service:/usr/lib/systemd/system/appmage-shared-store-check.service" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/box_archives.py:/usr/lib/appmage/appmage_storage_server/box_archives.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/worker_handlers.py:/usr/lib/appmage/appmage_storage_server/worker_handlers.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/db_export.py:/usr/lib/appmage/appmage_storage_server/db_export.py" \
    "mkosi.extra/usr/lib/appmage/appmage_storage_server/restore_staging.py:/usr/lib/appmage/appmage_storage_server/restore_staging.py" \
    "mkosi.extra/usr/lib/appmage/appmage-job-worker:/usr/lib/appmage/appmage-job-worker" \
    "mkosi.extra/usr/lib/appmage/appmage-job-ended:/usr/lib/appmage/appmage-job-ended" \
    "mkosi.extra/usr/lib/appmage/appmage-storage-drive:/usr/lib/appmage/appmage-storage-drive" \
    "mkosi.extra/usr/lib/appmage/appmage-storage-backup-browse:/usr/lib/appmage/appmage-storage-backup-browse" \
    "mkosi.extra/usr/lib/appmage/start-login-shell:/usr/lib/appmage/start-login-shell" \
    "mkosi.extra/usr/lib/appmage/appmage-log-keeper:/usr/lib/appmage/appmage-log-keeper" \
    "mkosi.extra/usr/lib/appmage/appmage-log-memory:/usr/lib/appmage/appmage-log-memory" \
    "mkosi.extra/usr/lib/systemd/user/appmage-log-keeper.service:/usr/lib/systemd/user/appmage-log-keeper.service" \
    "mkosi.extra/usr/lib/systemd/user/wayland-wm@.service.d/log-redirect.conf:/usr/lib/systemd/user/wayland-wm@.service.d/log-redirect.conf" \
    "mkosi.extra/usr/lib/systemd/system/user-runtime-dir@.service.d/20-appmage-log.conf:/usr/lib/systemd/system/user-runtime-dir@.service.d/20-appmage-log.conf" \
    "mkosi.extra/usr/lib/appmage/appmage-session-token:/usr/lib/appmage/appmage-session-token" \
    "mkosi.extra/usr/lib/appmage/appmage-log-out:/usr/lib/appmage/appmage-log-out" \
    "mkosi.extra/usr/lib/systemd/system/greetd.service.d/appmage-greeter-token-order.conf:/usr/lib/systemd/system/greetd.service.d/appmage-greeter-token-order.conf" \
    "mkosi.extra/usr/lib/systemd/system/greetd.service.d/appmage-plymouth-handoff.conf:/usr/lib/systemd/system/greetd.service.d/appmage-plymouth-handoff.conf" \
    "mkosi.extra/usr/lib/systemd/system/appmage-plymouth-handoff.service:/usr/lib/systemd/system/appmage-plymouth-handoff.service" \
    "mkosi.extra/usr/lib/systemd/system/plymouth-quit.service.d/50-appmage-splash-handoff.conf:/usr/lib/systemd/system/plymouth-quit.service.d/50-appmage-splash-handoff.conf" \
    "mkosi.extra/usr/lib/systemd/system/plymouth-quit-wait.service.d/50-appmage-splash-handoff.conf:/usr/lib/systemd/system/plymouth-quit-wait.service.d/50-appmage-splash-handoff.conf" \
    "mkosi.extra/usr/lib/appmage/appmage-plymouth-handoff:/usr/lib/appmage/appmage-plymouth-handoff" \
    "subsystems/web-runtime/session-agent/target/release/appmage-session-agent:/usr/bin/appmage-session-agent" \
    "subsystems/web-runtime/file-index/target/release/appmage-file-index:/usr/bin/appmage-file-index" \
    "subsystems/web-runtime/apps/user-session-server/systemd/appmage-file-index.service:/usr/lib/systemd/user/appmage-file-index.service" \
    "subsystems/web-runtime/appmage-streamd/target/release/appmage-streamd:/usr/bin/appmage-streamd" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-systemd-permissions.conf:/usr/lib/tmpfiles.d/appmage-systemd-permissions.conf" \
    "mkosi.extra/usr/bin/appmage-clipboard-sync:/usr/bin/appmage-clipboard-sync" \
    "subsystems/web-runtime/spice-viewer/bin/appmage-spice-viewer:/usr/bin/appmage-spice-viewer" \
    "mkosi.extra/usr/bin/appmage-machines:/usr/bin/appmage-machines" \
    "mkosi.extra/usr/lib/systemd/user/appmage-streamd.service:/usr/lib/systemd/user/appmage-streamd.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-streamd-system.service:/usr/lib/systemd/system/appmage-streamd-system.service" \
    "mkosi.extra/usr/lib/systemd/user/appmage-clipboard-sync.service:/usr/lib/systemd/user/appmage-clipboard-sync.service" \
    "mkosi.extra/usr/lib/systemd/user/appmage-clipboard-history.service:/usr/lib/systemd/user/appmage-clipboard-history.service" \
    "mkosi.extra/usr/lib/appmage/box_tray.py:/usr/lib/appmage/box_tray.py" \
    "mkosi.extra/usr/share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py:/usr/share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py" \
    "mkosi.extra/usr/lib/appmage/box_portal.py:/usr/lib/appmage/box_portal.py" \
    "mkosi.extra/usr/lib/appmage/box_session.py:/usr/lib/appmage/box_session.py" \
    "mkosi.extra/usr/lib/appmage/box_audio.py:/usr/lib/appmage/box_audio.py" \
    "mkosi.extra/usr/lib/appmage/box_camera.py:/usr/lib/appmage/box_camera.py" \
    "mkosi.extra/usr/lib/appmage/box_android_audio.py:/usr/lib/appmage/box_android_audio.py" \
    "mkosi.extra/usr/lib/systemd/user/appmage-box-audio@.service:/usr/lib/systemd/user/appmage-box-audio@.service" \
    "mkosi.extra/usr/lib/systemd/user/appmage-box-session@.service:/usr/lib/systemd/user/appmage-box-session@.service" \
    "mkosi.extra/usr/lib/appmage/appmage-clipboard-store:/usr/lib/appmage/appmage-clipboard-store" \
    "mkosi.extra/usr/lib/appmage/appmage-clipboard-offer:/usr/lib/appmage/appmage-clipboard-offer" \
    "mkosi.extra/usr/lib/systemd/user/wlsunset.service:/usr/lib/systemd/user/wlsunset.service" \
    "mkosi.extra/usr/lib/systemd/user/wayland-wm@.service.d/oom-protect.conf:/usr/lib/systemd/user/wayland-wm@.service.d/oom-protect.conf" \
    "mkosi.extra/usr/lib/systemd/user/wayland-session-bindpid@.service.d/oom-protect.conf:/usr/lib/systemd/user/wayland-session-bindpid@.service.d/oom-protect.conf" \
    "mkosi.extra/usr/lib/systemd/user/dbus-broker.service.d/oom-protect.conf:/usr/lib/systemd/user/dbus-broker.service.d/oom-protect.conf" \
    "subsystems/web-runtime/apps/user-session-server/systemd/appmage-wakeword.service:/usr/lib/systemd/user/appmage-wakeword.service" \
    "mkosi.extra/usr/lib/systemd/user/sockets.target.wants/podman.socket:/usr/lib/systemd/user/sockets.target.wants/podman.socket" \
    "mkosi.extra/usr/lib/systemd/user/sockets.target.wants/ssh-agent.socket:/usr/lib/systemd/user/sockets.target.wants/ssh-agent.socket" \
    "mkosi.extra/usr/lib/systemd/user/podman.socket.d/50-appmage-people.conf:/usr/lib/systemd/user/podman.socket.d/50-appmage-people.conf" \
    "mkosi.extra/usr/lib/systemd/user/ssh-agent.socket.d/50-appmage-people.conf:/usr/lib/systemd/user/ssh-agent.socket.d/50-appmage-people.conf" \
    "mkosi.extra/usr/lib/environment.d/50-appmage-ssh-agent.conf:/usr/lib/environment.d/50-appmage-ssh-agent.conf" \
    "mkosi.extra/etc/profile.d/appmage-session.sh:/usr/share/factory/etc/profile.d/appmage-session.sh" \
    "mkosi.extra/etc/ssh/ssh_config.d/50-appmage.conf:/usr/share/factory/etc/ssh/ssh_config.d/50-appmage.conf" \
    "mkosi.extra/usr/lib/systemd/user-preset/30-appmage-shell.preset:/usr/lib/systemd/user-preset/30-appmage-shell.preset" \
    "mkosi.extra/usr/lib/appmage/appmage-incus-permission-watch:/usr/lib/appmage/appmage-incus-permission-watch" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-incus.conf:/usr/lib/tmpfiles.d/appmage-incus.conf" \
    "mkosi.extra/usr/lib/sysctl.d/60-appmage-hardening.conf:/usr/lib/sysctl.d/60-appmage-hardening.conf" \
    "mkosi.extra/usr/lib/systemd/system/appmage-incus-permission-watch.service:/usr/lib/systemd/system/appmage-incus-permission-watch.service" \
    "mkosi.extra/usr/lib/systemd/system/qemu-guest-agent.service.d/appmage-virt-condition.conf:/usr/lib/systemd/system/qemu-guest-agent.service.d/appmage-virt-condition.conf" \
    "mkosi.extra/usr/lib/systemd/system/spice-vdagentd.service.d/appmage-vdagentd.conf:/usr/lib/systemd/system/spice-vdagentd.service.d/appmage-vdagentd.conf" \
    "mkosi.extra/usr/lib/systemd/system/spice-vdagentd.service.d/appmage-virt-condition.conf:/usr/lib/systemd/system/spice-vdagentd.service.d/appmage-virt-condition.conf" \
    "mkosi.extra/usr/lib/systemd/system/spice-vdagentd.socket.d/appmage-virt-condition.conf:/usr/lib/systemd/system/spice-vdagentd.socket.d/appmage-virt-condition.conf" \
    "mkosi.extra/usr/lib/systemd/user/spice-vdagent.service.d/appmage-vdagent.conf:/usr/lib/systemd/user/spice-vdagent.service.d/appmage-vdagent.conf" \
    "mkosi.extra/usr/lib/systemd/system/sockets.target.wants/spice-vdagentd.socket:/usr/lib/systemd/system/sockets.target.wants/spice-vdagentd.socket" \
    "mkosi.extra/usr/lib/systemd/user/graphical-session.target.wants/spice-vdagent.service:/usr/lib/systemd/user/graphical-session.target.wants/spice-vdagent.service" \
    "subsystems/web-runtime/remote-sessiond/media_worker.py:/usr/lib/appmage/remote-sessiond/media_worker.py" \
    "mkosi.extra/usr/lib/appmage/appmage-remote-sessionctl:/usr/lib/appmage/appmage-remote-sessionctl" \
    "mkosi.extra/usr/lib/appmage/appmage-remote-session-cleanup:/usr/lib/appmage/appmage-remote-session-cleanup" \
    ".runtime/build/appmage-remote-inputd:/usr/lib/appmage/appmage-remote-inputd" \
    ".runtime/build/remote-capture-poc/libgstappmagepipewire.so:/usr/lib/gstreamer-1.0/libgstappmagepipewire.so" \
    ".runtime/build/remote-capture-poc/libappmage-remote.so:/usr/lib/wayfire/libappmage-remote.so" \
    ".runtime/build/remote-capture-poc/libappmage-capture.so:/usr/lib/wayfire/libappmage-capture.so" \
    ".runtime/build/remote-capture-poc/libappmage-a11y.so:/usr/lib/wayfire/libappmage-a11y.so" \
    "mkosi.extra/usr/lib/appmage/appmage-compositor-prepare:/usr/lib/appmage/appmage-compositor-prepare" \
    "mkosi.extra/usr/lib/systemd/user/os-shell-lock.service:/usr/lib/systemd/user/os-shell-lock.service" \
    "mkosi.extra/usr/lib/systemd/logind.conf.d/50-appmage-lock-before-sleep.conf:/usr/lib/systemd/logind.conf.d/50-appmage-lock-before-sleep.conf" \
    "mkosi.extra/usr/lib/appmage/appmage-wayfire-ini-from-skel:/usr/lib/appmage/appmage-wayfire-ini-from-skel" \
    "mkosi.extra/usr/lib/appmage/appmage-capture-chooser:/usr/lib/appmage/appmage-capture-chooser" \
    "mkosi.extra/usr/lib/systemd/user/appmage-capture-portal.service:/usr/lib/systemd/user/appmage-capture-portal.service" \
    "mkosi.extra/usr/share/dbus-1/services/org.freedesktop.impl.portal.desktop.appmage.service:/usr/share/dbus-1/services/org.freedesktop.impl.portal.desktop.appmage.service" \
    "mkosi.extra/usr/share/xdg-desktop-portal/portals/appmage.portal:/usr/share/xdg-desktop-portal/portals/appmage.portal" \
    "mkosi.extra/usr/share/xdg-desktop-portal/appmageos-portals.conf:/usr/share/xdg-desktop-portal/appmageos-portals.conf" \
    "mkosi.extra/etc/xdg/xdg-desktop-portal-wlr/config:/usr/share/factory/etc/xdg/xdg-desktop-portal-wlr/config" \
    "mkosi.extra/etc/environment:/usr/share/factory/etc/environment" \
    "mkosi.extra/etc/containers/containers.conf.d/appmage-containers.conf:/usr/share/factory/etc/containers/containers.conf.d/appmage-containers.conf" \
    "mkosi.extra/usr/lib/appmage/appmage-remote-login-session.py:/usr/lib/appmage/appmage-remote-login-session.py" \
    ".runtime/build/appmage-remote-pam-session:/usr/lib/appmage/appmage-remote-pam-session" \
    "subsystems/web-runtime/etc-sync/target/release/appmage-etc-sync:/usr/lib/appmage/appmage-etc-sync" \
    "subsystems/web-runtime/pam-auth-helper/target/release/appmage-pam-auth:/usr/bin/appmage-pam-auth" \
    "subsystems/platform-capabilities/target/release/appmage-platform-capabilities:/usr/lib/appmage/appmage-platform-capabilities" \
    "mkosi.extra/usr/lib/appmage/etc-preserve-patterns.json:/usr/lib/appmage/etc-preserve-patterns.json" \
    "mkosi.extra/usr/lib/appmage/appmage-rootctl:/usr/lib/appmage/appmage-rootctl" \
    "mkosi.extra/usr/lib/appmage/appmage-subsystemctl:/usr/lib/appmage/appmage-subsystemctl" \
    "mkosi.extra/usr/lib/systemd/system/appmage-dbus-server.service:/usr/lib/systemd/system/appmage-dbus-server.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-account-identity-upgrade.service:/usr/lib/systemd/system/appmage-account-identity-upgrade.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-account-recovery.service:/usr/lib/systemd/system/appmage-account-recovery.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-removed-accounts.service:/usr/lib/systemd/system/appmage-removed-accounts.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-firewall.service:/usr/lib/systemd/system/appmage-firewall.service" \
    "mkosi.extra/usr/lib/systemd/system-preset/22-appmage-firewall.preset:/usr/lib/systemd/system-preset/22-appmage-firewall.preset" \
    "mkosi.extra/usr/lib/systemd/system/appmage-platform-capabilities.service:/usr/lib/systemd/system/appmage-platform-capabilities.service" \
    "mkosi.extra/usr/lib/systemd/system-preset/20-appmage-platform.preset:/usr/lib/systemd/system-preset/20-appmage-platform.preset" \
    "mkosi.extra/usr/lib/systemd/system-preset/21-appmage-security.preset:/usr/lib/systemd/system-preset/21-appmage-security.preset" \
    "mkosi.extra/usr/lib/systemd/system/appmage-job@.service:/usr/lib/systemd/system/appmage-job@.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-disk-job@.service:/usr/lib/systemd/system/appmage-disk-job@.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-storage-drive@.service:/usr/lib/systemd/system/appmage-storage-drive@.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-storage-backup-browse@.service:/usr/lib/systemd/system/appmage-storage-backup-browse@.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-remote-session@.service:/usr/lib/systemd/system/appmage-remote-session@.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-remote-media@.service:/usr/lib/systemd/system/appmage-remote-media@.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-remote-input@.service:/usr/lib/systemd/system/appmage-remote-input@.service" \
    "mkosi.extra/usr/share/dbus-1/system.d/org.appmage.Root1.conf:/usr/share/dbus-1/system.d/org.appmage.Root1.conf" \
    "mkosi.extra/usr/share/polkit-1/actions/org.appmage.subsystem.policy:/usr/share/polkit-1/actions/org.appmage.subsystem.policy" \
    "mkosi.extra/usr/share/polkit-1/rules.d/10-power.rules:/usr/share/polkit-1/rules.d/10-power.rules" \
    "mkosi.extra/usr/share/polkit-1/rules.d/20-datetime.rules:/usr/share/polkit-1/rules.d/20-datetime.rules" \
    "mkosi.extra/usr/share/polkit-1/rules.d/21-appmage-local-timezone.rules:/usr/share/polkit-1/rules.d/21-appmage-local-timezone.rules" \
    "mkosi.extra/usr/share/polkit-1/rules.d/37-appmage-accounts.rules:/usr/share/polkit-1/rules.d/37-appmage-accounts.rules" \
    "mkosi.extra/usr/share/polkit-1/rules.d/30-appmage-remote-session.rules:/usr/share/polkit-1/rules.d/30-appmage-remote-session.rules" \
    "mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules:/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules" \
    "mkosi.extra/usr/share/polkit-1/rules.d/36-appmage-mesh.rules:/usr/share/polkit-1/rules.d/36-appmage-mesh.rules" \
    "mkosi.extra/usr/lib/sysusers.d/appmage-machine-agent.conf:/usr/lib/sysusers.d/appmage-machine-agent.conf" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-machine-agent.conf:/usr/lib/tmpfiles.d/appmage-machine-agent.conf" \
    "subsystems/web-runtime/apps/machine-agent/main.js:/usr/share/appmage/web-runtime/apps/machine-agent/main.js" \
    "subsystems/web-runtime/apps/machine-agent/appmage-machine-agent.service:/usr/lib/systemd/system/appmage-machine-agent.service" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-storage-subvolumes.conf:/usr/lib/tmpfiles.d/appmage-storage-subvolumes.conf" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-storage.conf:/usr/lib/tmpfiles.d/appmage-storage.conf" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-subsystems.conf:/usr/lib/tmpfiles.d/appmage-subsystems.conf" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-incus.conf:/usr/lib/tmpfiles.d/appmage-incus.conf" \
    "mkosi.extra/usr/lib/tmpfiles.d/appmage-machines.conf:/usr/lib/tmpfiles.d/appmage-machines.conf" \
    "mkosi.extra/usr/share/appmage/models/wakeword-sherpa/encoder.int8.onnx:/usr/share/appmage/models/wakeword-sherpa/encoder.int8.onnx" \
    "mkosi.extra/usr/share/appmage/models/wakeword-sherpa/decoder.onnx:/usr/share/appmage/models/wakeword-sherpa/decoder.onnx" \
    "mkosi.extra/usr/share/appmage/models/wakeword-sherpa/joiner.int8.onnx:/usr/share/appmage/models/wakeword-sherpa/joiner.int8.onnx" \
    "mkosi.extra/usr/share/appmage/models/wakeword-sherpa/tokens.txt:/usr/share/appmage/models/wakeword-sherpa/tokens.txt" \
    "mkosi.extra/usr/share/appmage/models/wakeword-sherpa/bpe.model:/usr/share/appmage/models/wakeword-sherpa/bpe.model" \
    "mkosi.extra/usr/share/appmage/models/wakeword-sherpa/MODEL.md:/usr/share/appmage/models/wakeword-sherpa/MODEL.md" \
    "mkosi.extra/usr/share/appmage/models/wakeword-sherpa/keywords.txt:/usr/share/appmage/models/wakeword-sherpa/keywords.txt" \
    "mkosi.extra/usr/share/appmage/models/wakeword-mww/hey_appmage.json:/usr/share/appmage/models/wakeword-mww/hey_appmage.json" \
    "mkosi.extra/usr/share/appmage/models/wakeword-mww/hey_appmage.tflite:/usr/share/appmage/models/wakeword-mww/hey_appmage.tflite"; do
    src="${mapping%%:*}"
    dest="${mapping#*:}"
    # The "Hey AppMage" model is not in the public source: without it the wake phrase is unavailable.
    if [[ "$src" == */wakeword-mww/* && ! -e "$ROOT_DIR/$src" ]]; then
      echo "==> [Sync] $src is not in this checkout; skipped (the Hey AppMage wake phrase is unavailable)."
      continue
    fi
    "${ssh_base[@]}" "mkdir -p '$(dirname "$dest")'"
    # Write-then-rename rather than a direct scp write: several of these
    # (appmage-session-agent, libappmage-remote.so) can be actively running
    # or mapped by a live process at sync time on a real /usr path (unlike
    # the old sysext, a different inode never conflicting with what's
    # running). A direct write hits ETXTBSY ("dest open ... Failure",
    # confirmed live 2026-08-16); rename() replacing the path is always
    # safe, the running process keeps its old inode until it exits.
    if [[ -L "$ROOT_DIR/$src" ]]; then
      source "$ROOT_DIR/scripts/lib/sync-symlink.sh"
      sync_install_symlink "$ROOT_DIR/$src" "$dest" "${ssh_base[@]}"
    else
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$ROOT_DIR/$src" "$VM_SSH_USER@$VM_SSH_HOST:$dest.new"
      "${ssh_base[@]}" "mv -f '$dest.new' '$dest'"
    fi
  done
  # TFLite C library for the wake-word daemon (TASK-631): built from pinned source by
  # `just tflite-c` / build-os.sh, never tracked in mkosi.extra. Sync does not start the
  # ~35 min cold build itself; it deploys the last build when there is one.
  tflite_lib="$ROOT_DIR/.runtime/tflite-c/libtensorflowlite_c.so"
  if [[ -s "$tflite_lib" ]]; then
    tflite_out="$(APPMAGE_SOURCE_ROOT="$ROOT_DIR" "$ROOT_DIR/scripts/build-tflite-c.sh" --if-built 2>/dev/null || true)"
    if [[ -n "$tflite_out" ]]; then
      "${ssh_base[@]}" "mkdir -p /usr/lib/appmage/wakeword /usr/share/licenses/appmage-tflite-c"
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$tflite_out/libtensorflowlite_c.so" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/appmage/wakeword/libtensorflowlite_c.so.new"
      "${ssh_base[@]}" "chmod 0644 /usr/lib/appmage/wakeword/libtensorflowlite_c.so.new && mv -f /usr/lib/appmage/wakeword/libtensorflowlite_c.so.new /usr/lib/appmage/wakeword/libtensorflowlite_c.so"
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$tflite_out"/licenses/* "$tflite_out/provenance.json" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/licenses/appmage-tflite-c/"
    else
      echo "==> [Sync] WARNING: the TFLite build is out of date with its recipe; run 'just tflite-c'." >&2
    fi
  else
    echo "==> [Sync] WARNING: no TFLite C library built yet; run 'just tflite-c' (wake word falls back to sherpa)." >&2
  fi
  # modules-load.d is consumed at boot. Apply the VM driver immediately as
  # well, so a live sync repairs an already-running development guest.
  "${ssh_base[@]}" "modprobe virtio_gpu 2>/dev/null || true; modprobe ntsync 2>/dev/null || true; systemd-tmpfiles --create /usr/lib/tmpfiles.d/appmage-systemd-permissions.conf /usr/lib/tmpfiles.d/appmage-storage.conf; systemctl disable --now appmage-public-storage.path 2>/dev/null || true; rm -f /usr/lib/systemd/system/appmage-public-storage.path /usr/lib/systemd/system/appmage-public-storage.service; systemctl daemon-reload; systemctl preset appmage-platform-capabilities.service appmage-security-signature-seed.service appmage-security-signatures.timer clamav-daemon.socket; systemctl restart appmage-platform-capabilities.service; systemctl start appmage-security-signatures.timer"
  for mapping in \
    "mkosi.extra/usr/lib/appmage/appmage-installerd.py:/usr/lib/appmage/appmage-installerd.py" \
    "mkosi.extra/usr/lib/appmage/appmage_disk_protection.py:/usr/lib/appmage/appmage_disk_protection.py" \
    "mkosi.extra/usr/lib/appmage/appmage_install_progress.py:/usr/lib/appmage/appmage_install_progress.py" \
    "mkosi.extra/usr/lib/appmage/appmage_manual_partitions.py:/usr/lib/appmage/appmage_manual_partitions.py" \
    "mkosi.extra/usr/lib/appmage/appmage_other_systems.py:/usr/lib/appmage/appmage_other_systems.py" \
    "mkosi.extra/usr/lib/appmage/appmage_drive_checks.py:/usr/lib/appmage/appmage_drive_checks.py" \
    "mkosi.extra/usr/lib/appmage/appmage_secureboot_keys.py:/usr/lib/appmage/appmage_secureboot_keys.py" \
    "mkosi.extra/usr/share/appmage/secureboot/start-program-signers/0.2.0.crt:/usr/share/appmage/secureboot/start-program-signers/0.2.0.crt" \
    "mkosi.extra/usr/share/appmage/secureboot/start-program-signers/0.3.0.crt:/usr/share/appmage/secureboot/start-program-signers/0.3.0.crt" \
    "mkosi.extra/usr/lib/appmage/appmage-disk-protection:/usr/lib/appmage/appmage-disk-protection" \
    "mkosi.extra/usr/lib/systemd/system/appmage-disk-protection-firstboot.service:/usr/lib/systemd/system/appmage-disk-protection-firstboot.service" \
    "mkosi.extra/usr/local/bin/appmage-portable-write-policy.sh:/usr/local/bin/appmage-portable-write-policy.sh" \
    "mkosi.extra/usr/lib/udev/rules.d/61-appmage-slow-usb-queue.rules:/usr/lib/udev/rules.d/61-appmage-slow-usb-queue.rules" \
    "mkosi.extra/usr/lib/udev/rules.d/71-appmage-game-controllers.rules:/usr/lib/udev/rules.d/71-appmage-game-controllers.rules" \
    "mkosi.extra/usr/lib/modules-load.d/appmage-ntsync.conf:/usr/lib/modules-load.d/appmage-ntsync.conf" \
    "mkosi.extra/usr/lib/appmage/prepare-persistent-storage:/usr/lib/appmage/prepare-persistent-storage" \
    "mkosi.extra/usr/lib/appmage/appmage_cache_policy.py:/usr/lib/appmage/appmage_cache_policy.py" \
    "mkosi.extra/usr/lib/appmage/appmage-cache-policy:/usr/lib/appmage/appmage-cache-policy" \
    "mkosi.extra/usr/lib/systemd/system/appmage-cache-policy@.service:/usr/lib/systemd/system/appmage-cache-policy@.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-cache-trim.service:/usr/lib/systemd/system/appmage-cache-trim.service" \
    "mkosi.extra/usr/lib/systemd/system/appmage-cache-trim.timer:/usr/lib/systemd/system/appmage-cache-trim.timer" \
    "mkosi.extra/usr/lib/systemd/system/user@.service.d/55-appmage-cache-policy.conf:/usr/lib/systemd/system/user@.service.d/55-appmage-cache-policy.conf" \
    "mkosi.extra/usr/lib/systemd/system-preset/20-appmage-live.preset:/usr/lib/systemd/system-preset/20-appmage-live.preset" \
    "mkosi.extra/usr/lib/systemd/system/systemd-boot-update.service.d/10-own-start-program.conf:/usr/lib/systemd/system/systemd-boot-update.service.d/10-own-start-program.conf" \
    "mkosi.extra/usr/lib/appmage/appmage-efi-boot-reconcile:/usr/lib/appmage/appmage-efi-boot-reconcile" \
    "mkosi.extra/usr/lib/systemd/system/appmage-efi-boot-reconcile.service:/usr/lib/systemd/system/appmage-efi-boot-reconcile.service" \
    "mkosi.extra/usr/lib/systemd/system-preset/22-appmage-efi-boot-reconcile.preset:/usr/lib/systemd/system-preset/22-appmage-efi-boot-reconcile.preset" \
    "mkosi.extra/usr/lib/appmage/appmage-installerctl:/usr/lib/appmage/appmage-installerctl" \
    "mkosi.extra/usr/lib/systemd/system/appmage-installerd.service:/usr/lib/systemd/system/appmage-installerd.service" \
    "mkosi.extra/usr/share/dbus-1/system.d/org.appmage.Installer1.conf:/usr/share/dbus-1/system.d/org.appmage.Installer1.conf" \
    "mkosi.extra/usr/share/dbus-1/system.d/org.appmage.installer-homed.conf:/usr/share/dbus-1/system.d/org.appmage.installer-homed.conf" \
    "mkosi.extra/usr/share/dbus-1/system-services/org.appmage.Installer1.service:/usr/share/dbus-1/system-services/org.appmage.Installer1.service" \
    "mkosi.extra/usr/share/polkit-1/actions/org.appmage.installer.policy:/usr/share/polkit-1/actions/org.appmage.installer.policy" \
    "mkosi.extra/usr/share/applications/org.appmage.Installer.desktop:/usr/share/applications/org.appmage.Installer.desktop" \
    "mkosi.extra/usr/lib/systemd/system-preset/20-appmage-plymouth.preset:/usr/lib/systemd/system-preset/20-appmage-plymouth.preset" \
    "mkosi.extra/usr/share/plymouth/themes/appmage/watermark.png:/usr/share/plymouth/themes/appmage/watermark.png" \
    "mkosi.extra/usr/share/plymouth/themes/appmage/appmage.plymouth:/usr/share/plymouth/themes/appmage/appmage.plymouth"; do
    host="${mapping%%:*}"
    guest="${mapping#*:}"
    "${ssh_base[@]}" "mkdir -p '$(dirname "$guest")'"
    case "$guest" in
      # A running compositor or daemon keeps these mapped: overwriting in place can crash it. Stage and rename.
      *.so|/usr/bin/*)
        sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$ROOT_DIR/$host" "$VM_SSH_USER@$VM_SSH_HOST:$guest.sync-new"
        "${ssh_base[@]}" "chmod --reference='$guest' '$guest.sync-new' 2>/dev/null || chmod 0755 '$guest.sync-new'; mv -f '$guest.sync-new' '$guest'" ;;
      *)
        sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$ROOT_DIR/$host" "$VM_SSH_USER@$VM_SSH_HOST:$guest" ;;
    esac
  done
  # The queue rule above applies to sticks plugged in from now on; the disk that holds /var gets it at the next boot.
  "${ssh_base[@]}" "udevadm control --reload"
  # TASK-603 /etc files go through their factory copies (above) so a reboot keeps them.
  "${ssh_base[@]}" "/usr/lib/appmage/appmage-etc-sync --generate-manifest && /usr/lib/appmage/appmage-etc-sync --path xdg/xdg-desktop-portal-wlr/config && /usr/lib/appmage/appmage-etc-sync --path environment"
  # Journal level, audit and size limits, and the login-history PAM lines (the script they run is
  # made executable first). journald is restarted only when its configuration changed.
  "${ssh_base[@]}" "set -e; chmod 0755 /usr/lib/appmage/appmage-login-record; conf=/etc/systemd/journald.conf.d; before=\$(cat \$conf/*.conf 2>/dev/null | sha256sum); for f in systemd/journald.conf.d/20-appmage-persistent.conf systemd/journald.conf.d/30-appmage-dev-verbose.conf pam.d/greetd pam.d/appmage-remote; do /usr/lib/appmage/appmage-etc-sync --path \$f; done; if [ \"\$before\" != \"\$(cat \$conf/*.conf | sha256sum)\" ]; then systemctl restart systemd-journald.service; fi"
  # Files deleted from the source tree tonight (2026-08-19) that a
  # previously-synced guest may still have on disk -- stale, but harmless
  # left in place; remove them so the guest actually matches the repo state
  # rather than accumulating dead files across repeated syncs.
  "${ssh_base[@]}" "rm -f /usr/local/bin/appmage-autostart.py /usr/lib/systemd/user/appmage-live-installer.service /usr/lib/systemd/user-preset/20-appmage-live.preset /usr/lib/appmage/appmage-incus-socket-monitor /usr/lib/systemd/system/appmage-incus-socket-monitor.service"
  "${ssh_base[@]}" "chmod 0755 /usr/lib/appmage/appmage-job-worker /usr/lib/appmage/appmage-job-ended /usr/lib/appmage/appmage-storage-drive /usr/lib/appmage/appmage-storage-backup-browse"
  "${ssh_base[@]}" "mkdir -p /usr/lib/systemd/user/graphical-session.target.wants && ln -sfn ../appmage-clipboard-history.service /usr/lib/systemd/user/graphical-session.target.wants/appmage-clipboard-history.service && chmod 0755 /usr/lib/appmage/appmage-user-dirs /usr/lib/appmage/appmage_machines_owner.py /usr/lib/appmage/appmage-plymouth-handoff /usr/lib/appmage/appmage-clipboard-store /usr/lib/appmage/appmage-clipboard-offer /usr/bin/appmage-streamd /usr/bin/appmage-clipboard-sync /usr/bin/appmage-spice-viewer /usr/bin/appmage-machines /usr/lib/appmage/appmage-dbus-server.py /usr/lib/appmage/appmage-rootctl /usr/lib/appmage/appmage-android-box /usr/lib/appmage/appmage-subsystemctl /usr/lib/appmage/appmage-installerd.py /usr/lib/appmage/appmage-installerctl /usr/lib/appmage/appmage-remote-sessionctl /usr/lib/appmage/appmage-remote-session-cleanup /usr/lib/appmage/appmage-trial-desktop /usr/lib/appmage/appmage-remote-login-session.py /usr/lib/appmage/appmage-remote-pam-session /usr/lib/appmage/appmage-remote-inputd /usr/lib/appmage/appmage-etc-sync /usr/bin/appmage-session-agent /usr/bin/appmage-file-index && chown -R root:root /usr/share/factory/etc /etc && chmod -R go-w /usr/share/factory/etc /etc && chmod 0440 /etc/sudoers /etc/sudoers.d/* /usr/share/factory/etc/sudoers /usr/share/factory/etc/sudoers.d/* 2>/dev/null || true && /usr/lib/appmage/appmage-etc-sync --generate-manifest && /usr/lib/appmage/appmage-etc-sync && systemd-tmpfiles --create /usr/lib/tmpfiles.d/appmage-systemd-permissions.conf && (command -v dconf >/dev/null 2>&1 && dconf update || true) && rm -f /etc/sudoers.d/appmage-subsystems /etc/sudoers.d/appmage-users /etc/sudoers.d/zz-appmage-rootctl /etc/sudoers.d/zz-appmage-users && (getent passwd appmage-agent >/dev/null || systemd-sysusers /usr/lib/sysusers.d/appmage-machine-agent.conf) && systemd-sysusers /usr/lib/sysusers.d/appmage-machine-agent.conf /usr/lib/sysusers.d/appmage-mesh.conf && chmod 0755 /usr/bin/appmage-meshd && systemd-tmpfiles --create --remove /usr/lib/tmpfiles.d/appmage-ai-agent.conf /usr/lib/tmpfiles.d/appmage-runtime.conf && systemd-tmpfiles --create /usr/lib/tmpfiles.d/appmage-subsystems.conf /usr/lib/tmpfiles.d/appmage-machine-agent.conf /usr/lib/tmpfiles.d/appmage-incus.conf /usr/lib/tmpfiles.d/appmage-machines.conf && systemd-tmpfiles --create --prefix=/var/lib/appmage/app-content /usr/lib/tmpfiles.d/appmage-storage-subvolumes.conf && chmod 0755 /usr/lib/appmage/appmage-disk-protection /usr/lib/appmage/appmage-cache-policy /usr/local/bin/appmage-portable-write-policy.sh /usr/lib/appmage/prepare-persistent-storage && systemctl daemon-reload && systemctl enable appmage-cache-trim.timer"
  "${ssh_base[@]}" "(systemctl reload dbus.service || systemctl kill -s HUP dbus.service); systemctl restart polkit.service; systemctl enable appmage-dbus-server.service appmage-account-recovery.service appmage-installerd.service appmage-machine-agent.service; systemctl try-restart appmage-firewall.service; systemctl restart appmage-dbus-server.service appmage-installerd.service appmage-machine-agent.service; systemctl is-active --quiet appmage-dbus-server.service"
  meshd_after="$("${ssh_base[@]}" "sha256sum /usr/bin/appmage-meshd 2>/dev/null | cut -d' ' -f1" || true)"
  if [[ -n "$meshd_after" && "$meshd_after" != "$meshd_before" ]]; then
    # try-restart: only a running meshd (Root1 decides whether it should run at all).
    echo "==> [Sync] appmage-meshd changed: restarting it if it is running..."
    "${ssh_base[@]}" "systemctl try-restart appmage-meshd.service"
  fi
  "${ssh_base[@]}" "if [ ! -e /run/appmage/machine-agent/enrolled ] && [ -s \"\$(/usr/lib/appmage/appmage-user-dirs 1000 --get appState)/agent-token\" ]; then state=\$(/usr/lib/appmage/appmage-user-dirs 1000 --get appState); /usr/lib/appmage/appmage-rootctl remote-agent-enroll \"\$state/agent-config.json\" \"\$state/agent-token\"; fi"

  echo "==> [Sync] Removing the baseline VPN (replaced by the AppMage mesh, P4-AC1)..."
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    "$ROOT_DIR/mkosi.extra/usr/lib/tmpfiles.d/appmage-obsolete-baseline-vpn.conf" "$VM_SSH_USER@$VM_SSH_HOST:/usr/lib/tmpfiles.d/appmage-obsolete-baseline-vpn.conf"
  "${ssh_base[@]}" "(systemctl disable --now netbird.service 2>/dev/null || true) && rm -f /usr/lib/systemd/system/netbird.service /usr/lib/systemd/system-preset/40-supernet.preset /usr/bin/netbird && systemd-tmpfiles --remove /usr/lib/tmpfiles.d/appmage-obsolete-baseline-vpn.conf"
  "${ssh_base[@]}" "systemctl daemon-reload"
  # Shared models and assets from before are read once, in the background (its marker file skips it afterwards).
  "${ssh_base[@]}" "chmod 0755 /usr/lib/appmage/appmage-shared-store-check && mkdir -p /usr/lib/systemd/system/graphical.target.wants && ln -sfn ../appmage-shared-store-check.service /usr/lib/systemd/system/graphical.target.wants/appmage-shared-store-check.service && systemctl start --no-block appmage-shared-store-check.service"
fi

# 5. Sync core app sources
echo "==> [Sync] Copying AppMageOS core app to $GUEST_CORE..."
copy_tree "$ROOT_DIR/subsystems/web-runtime/apps/system-ui-server" "$GUEST_CORE" \
  --exclude node_modules \
  --exclude '/src/server/defaults/themes-store/*/wallpapers' \
  --exclude .runtime \
  --exclude .git

# The password checker of earlier images; appmage-pam-auth is the only one now.
"${ssh_base[@]}" "rm -f /usr/local/bin/appmage-authenticate.py"

if [ "$APP_ONLY" -ne 1 ]; then
  # Resolve from the committed lockfile on the guest, never by copying the
  # workstation's node_modules: a stale host tree shipped an old dependency set
  # and crashed the session server (2026-12-15, @jellybrick/dbus-next), and it
  # carried hundreds of packages the image never installs. Dev dependencies
  # stay on synced dev machines for guest-side `os-cfg rpc transpile`.
  echo "==> [Sync] Installing locked core app dependencies in guest..."
  "${ssh_base[@]}" "cd $GUEST_CORE && /usr/bin/bun install --frozen-lockfile"
else
  # App-only sync still copies package.json and the lockfile. Resolve them in
  # place so a newly declared runtime dependency cannot crash the restarted
  # session server while the source and guest node_modules disagree.
  echo "==> [Sync] Reconciling locked core app dependencies in guest..."
  "${ssh_base[@]}" "cd $GUEST_CORE && /usr/bin/bun install --frozen-lockfile --production"
  # App-only validation must exercise the same immutable catalog, creator
  # inventory, and runtime docs that an image build installs.
  sync_agent_platform_assets
fi

# 6. Recreate guest-local symlinks and permissions
if [ "$APP_ONLY" -ne 1 ]; then
  echo "==> [Sync] Creating guest-local node module links..."
  "${ssh_base[@]}" "bash -s" <<EOF
set -euo pipefail

mkdir -p '$GUEST_CORE/node_modules/@magictech'

rm -rf '$GUEST_CORE/node_modules/@magictech/appbuilder-framework'
ln -sfn '$GUEST_OS_CORE/src/framework-compat' '$GUEST_CORE/node_modules/@magictech/appbuilder-framework'

rm -rf '$GUEST_OS_CORE/apps'
ln -sfn '/usr/share/appmage/web-runtime/apps' '$GUEST_OS_CORE/apps'

  rm -f /usr/bin/os-cfg /usr/local/bin/os-cfg  # images before 2026-12-17 had it in /usr/local/bin
  cat > /usr/bin/os-cfg <<'WRAPPER'
#!/usr/bin/env bash
cd /usr/share/appmage/web-runtime/apps/system-ui-server
exec /usr/bin/bun src/bin/os-cfg.js "\$@"
WRAPPER
  chmod +x "$GUEST_CORE/src/bin/os-cfg.js" /usr/bin/os-cfg
EOF

  echo "==> [Sync] Deploying system tray and notifications tester app..."
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "mkosi.extra/usr/local/bin/appmage-tray-test.py" "$VM_SSH_USER@$VM_SSH_HOST:/usr/local/bin/appmage-tray-test.py"
  "${ssh_base[@]}" "chmod +x /usr/local/bin/appmage-tray-test.py"
  "${ssh_base[@]}" "mkdir -p /usr/share/applications"
  sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "mkosi.extra/usr/share/applications/appmage-tray-test.desktop" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/applications/appmage-tray-test.desktop"
fi

if [ "$APP_ONLY" -eq 1 ]; then
  echo "==> [Sync] Deploying SVG icons to guest..."
  "${ssh_base[@]}" "mkdir -p /usr/share/icons/hicolor/scalable/apps/ /usr/share/applications/"
  for icon_path in "$ROOT_DIR/mkosi.extra/usr/share/icons/hicolor/scalable/apps/"*.svg; do
    if [ -f "$icon_path" ]; then
      icon="$(basename "$icon_path")"
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        "$icon_path" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/icons/hicolor/scalable/apps/$icon"
    fi
  done
  for desktop_path in "$ROOT_DIR/mkosi.extra/usr/share/applications/"{*.desktop,mimeapps.list}; do
    if [ -f "$desktop_path" ]; then
      desktop_file="$(basename "$desktop_path")"
      sshpass -p "$VM_SSH_PASSWORD" scp -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        "$desktop_path" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/applications/$desktop_file"
    fi
  done
  "${ssh_base[@]}" "gtk-update-icon-cache -f -t /usr/share/icons/hicolor 2>/dev/null || true; update-desktop-database /usr/share/applications 2>/dev/null || true"

  # TASK-648: the default sound set (scripts/gen-default-sounds.mjs), a freedesktop sound theme.
  # The old WAV files (wake chime, ringtones, alerts) it replaced are removed from the guest.
  if [ -d "$ROOT_DIR/mkosi.extra/usr/share/sounds/appmage/stereo" ]; then
    echo "==> [Sync] Deploying the default sound set to guest..."
    "${ssh_base[@]}" "rm -rf /usr/share/sounds/appmage /usr/share/appmage/sounds/ringtones && rm -f /usr/share/appmage/sounds/wake-chime.wav && mkdir -p /usr/share/sounds"
    sshpass -p "$VM_SSH_PASSWORD" scp -r -P "$VM_SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
      "$ROOT_DIR/mkosi.extra/usr/share/sounds/appmage" "$VM_SSH_USER@$VM_SSH_HOST:/usr/share/sounds/"
  fi

  "${ssh_base[@]}" "systemctl reload dbus 2>/dev/null || true"
  enable_guest_user_units
  relock_guest_usr
  refresh_guest_runtime_namespaces

  echo "==> [Sync] Reloading development agents..."
  "${ssh_base[@]}" "if systemctl is-enabled appmage-machine-agent.service >/dev/null 2>&1; then systemctl restart appmage-machine-agent.service; fi"

  echo "==> [Sync] Fast app-only sync completed with fresh runtime namespaces!"
  exit 0
fi

"${ssh_base[@]}" "systemctl reload dbus 2>/dev/null || true"
enable_guest_user_units
relock_guest_usr
refresh_guest_runtime_namespaces


# 8. Start guest services and wait for readiness
if [ "$NO_RESTART" -ne 1 ]; then
  echo "==> [Sync] Masking and stopping swaync to capture system/external notifications..."
  "${ssh_base[@]}" "systemctl --global mask swaync.service 2>/dev/null || true"
  "${ssh_base[@]}" "systemctl --user -M appmage@ stop swaync.service 2>/dev/null || true"

  if [ "$CLEAR_WEBKIT_DATA" -eq 1 ]; then
    echo "==> [Sync] Explicitly clearing guest WebKit cache and storage..."
    "${ssh_base[@]}" "rm -rf /var/cache/appmage/users/*/webkitgtk /var/cache/appmage/users/*/.cache/webkitgtk /home/appmage/.cache/webkitgtk /home/appmage/.cache/shell/WebKitCache /home/appmage/.local/share/shell/storage 2>/dev/null || true"
  else
    echo "==> [Sync] Preserving WebKit cache, cookies, storage, and browser history."
  fi

  echo "==> [Sync] Starting all guest services in correct dependency sequence..."
  "${ssh_base[@]}" "systemctl disable web-runtime.service 2>/dev/null || true"
  "${ssh_base[@]}" "systemctl disable appmage-framework-desktop.service 2>/dev/null || true"
  "${ssh_base[@]}" "systemctl stop appmage-framework-desktop.service 2>/dev/null || true"
  "${ssh_base[@]}" "rm -f /etc/systemd/system/appmage-framework-desktop.service /usr/local/bin/appmage-framework-desktop"
  "${ssh_base[@]}" "systemctl enable user-session-gateway.service 2>/dev/null || true"
  "${ssh_base[@]}" "systemctl restart appmage-machine-agent.service"
  "${ssh_base[@]}" "systemctl start user-session-gateway.service"
  "${ssh_base[@]}" "systemctl start greetd"

  echo "==> [Sync] Waiting for guest port 7070 (proxy) to become active..."
  "${ssh_base[@]}" "bash -c '
  for i in {1..200}; do
    if curl -s http://localhost:7070/api/health | grep -qE \"(\\\"ready\\\":true|\\\"status\\\":\\\"ok\\\")\"; then
      echo \"      Port 7070 is active and responsive!\"
      exit 0
    fi
    sleep 0.5
  done
  echo \"Warning: Timeout waiting for port 7070 to become active.\" >&2
  exit 1
  '"
else
  echo "==> [Sync] Skipping service restart and readiness check."
fi

echo "==> [Sync] All-in-one synchronization and deployment completed successfully!"
