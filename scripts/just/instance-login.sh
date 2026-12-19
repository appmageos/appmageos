#!/usr/bin/env bash
# instance-login.sh -- log a user in on a dev instance without a person at the
# keyboard, so agents are not stopped by a reboot or logout. Behind:
#
#   just instance set-login-secret --instance <name> --user <user>   (prompts; you type the password)
#   just instance login --instance <name> [--user <user>] [--switch] [--timeout <ms>]
#   just instance clear-login-secret --instance <name> [--user <user>]
#   just instance auth-prompt --instance <name> [--user <user>] [--wait <s>] [--expect <action-id-part>]
#
# (--name works as well as --instance.)
#
# The password is stored on THIS host only, in .runtime/dev-login/<instance>/<user>
# (git-ignored, never part of an image; directory 0700, file 0600). `login`
# streams it over stdin -- QGA input-data for VMs, the persistent SSH channel
# for hardware -- into `os-cfg ui login --password-stdin` on the instance, which
# drives the real login screen through the native greeter bridge (real PAM, no
# autologin, no mock transition). It never appears in a command line, a log, or
# command output. Agents: use `login`, never open the secret file.
#
#   login without --user uses the instance's only stored user.
#   Already logged in as that user -> succeeds without typing anything.
#   Another user logged in -> refuses; --switch logs them out first (their
#   unsaved work is lost).
#
# auth-prompt (dev images only): answers the open
# administrator password dialog on the instance with the same stored secret,
# so demo recordings and tests do not wait for a person. The real dialog still
# shows; the password is typed into its own field and its own Continue button
# is clicked (os-cfg ui auth-prompt, shell dialog_automation.rs). Refuses: an
# instance not listed in .runtime/agent-login-instances.txt, a non-dev image, no stored secret, a
# prompt for another user, or --expect matching none of its action ids.
# Waits up to --wait seconds (default 30) for the prompt to appear.
#
# Exit codes: 0 success / authorized, 1 login or authentication failed,
# 2 bad usage / refused / no stored secret, 3 auth-prompt: nothing pending.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# The overrides exist for scripts/test/instance-auth-prompt.test.mjs only.
STORE="${APPMAGE_INSTANCE_STORE:-$ROOT_DIR/scripts/lib/instance-store.sh}"
RUN="${APPMAGE_INSTANCE_RUN:-$ROOT_DIR/scripts/just/run.sh}"
SECRETS="${APPMAGE_DEV_LOGIN_DIR:-$ROOT_DIR/.runtime/dev-login}"
USER_RE='^[a-z_][a-z0-9_-]{0,31}$'
# Instances authorized for agent work: one name per line in the git-ignored
# .runtime/agent-login-instances.txt (# starts a comment). Without that file only `default` is authorized.
AUTHORIZED_FILE="${APPMAGE_AGENT_LOGIN_INSTANCES_FILE:-$ROOT_DIR/.runtime/agent-login-instances.txt}"
AUTHORIZED_INSTANCES=()
if [[ -f "$AUTHORIZED_FILE" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"; line="${line//[[:space:]]/}"
    [[ -n "$line" ]] && AUTHORIZED_INSTANCES+=("$line")
  done <"$AUTHORIZED_FILE"
else
  AUTHORIZED_INSTANCES=(default)
fi
DEV_MARKER=/usr/lib/appmage/development-mode

usage() { sed -n '2,35p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }
die() { echo "Error: $*" >&2; exit "${2:-2}"; }

ACTION="${1:-}"; shift || true
NAME=""; LOGIN_USER=""; SWITCH=""; TIMEOUT="90000"; WAIT="30"; EXPECT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance|--name) NAME="${2:-}"; shift 2 ;;
    --user) LOGIN_USER="${2:-}"; shift 2 ;;
    --switch) SWITCH="--switch"; shift ;;
    --timeout) TIMEOUT="${2:-}"; shift 2 ;;
    --wait) WAIT="${2:-}"; shift 2 ;;
    --expect) EXPECT="${2:-}"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) die "unknown argument '$1'" ;;
  esac
done
[[ -n "$NAME" ]] || die "--instance <name> is required."
[[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid instance name '$NAME'."
"$STORE" show --name "$NAME" >/dev/null 2>&1 || die "instance '$NAME' not found. Run 'just instance list'."
[[ "$TIMEOUT" =~ ^[0-9]+$ ]] || die "--timeout must be milliseconds."
[[ -z "$LOGIN_USER" || "$LOGIN_USER" =~ $USER_RE ]] || die "invalid user name '$LOGIN_USER'."
[[ "$WAIT" =~ ^[0-9]{1,4}$ && "$WAIT" -le 3600 ]] || die "--wait must be seconds, 0..3600."
[[ -z "$EXPECT" || "$EXPECT" =~ ^[A-Za-z0-9._-]{1,80}$ ]] || die "--expect is part of an action id (letters, digits, . _ -)."
DIR="$SECRETS/$NAME"

stored_users() { [[ -d "$DIR" ]] && find "$DIR" -maxdepth 1 -type f -printf '%f\n' | sort || true; }

pick_user() {
  [[ -n "$LOGIN_USER" ]] && return 0
  local users; users="$(stored_users)"
  local count; count="$(grep -c . <<<"$users" || true)"
  [[ "$count" -eq 1 ]] || die "$( [[ "$count" -eq 0 ]] && echo "no login secret stored for '$NAME'. Run: just instance set-login-secret --instance $NAME --user <user>" || echo "several users stored for '$NAME' ($(tr '\n' ' ' <<<"$users")); pass --user")"
  LOGIN_USER="$users"
}

case "$ACTION" in
  set-login-secret)
    [[ -n "$LOGIN_USER" ]] || die "--user <user> is required."
    [[ -r /dev/tty ]] || die "set-login-secret needs a terminal: run it yourself (agents never handle the password)."
    umask 077
    mkdir -p "$DIR"; chmod 700 "$SECRETS" "$DIR"
    IFS= read -rs -p "Password for $LOGIN_USER on $NAME: " first </dev/tty; echo >/dev/tty
    IFS= read -rs -p "Again: " second </dev/tty; echo >/dev/tty
    [[ -n "$first" ]] || die "empty password; nothing stored."
    [[ "$first" == "$second" ]] || { unset first second; die "passwords differ; nothing stored."; }
    printf '%s' "$first" >"$DIR/$LOGIN_USER.tmp"   # printf is a builtin: not visible in the process list
    unset first second
    chmod 600 "$DIR/$LOGIN_USER.tmp"; mv -f "$DIR/$LOGIN_USER.tmp" "$DIR/$LOGIN_USER"
    echo "Stored. Agents can now run: just instance login --instance $NAME --user $LOGIN_USER"
    ;;
  login)
    pick_user
    FILE="$DIR/$LOGIN_USER"
    [[ -f "$FILE" ]] || die "no login secret for $LOGIN_USER on '$NAME'. Run: just instance set-login-secret --instance $NAME --user $LOGIN_USER"
    echo "Logging $LOGIN_USER in on $NAME..." >&2
    QGA_STDIN=1 "$ROOT_DIR/scripts/just/run.sh" --instance "$NAME" -- \
      "os-cfg ui login --user $LOGIN_USER --password-stdin --timeout $TIMEOUT $SWITCH" <"$FILE" || exit 1
    ;;
  auth-prompt)
    authorized=""
    for allowed in "${AUTHORIZED_INSTANCES[@]}"; do [[ "$NAME" == "$allowed" ]] && authorized=1; done
    [[ -n "$authorized" ]] || die "'$NAME' is not an authorized dev instance (${AUTHORIZED_INSTANCES[*]}); auth-prompt refuses."
    pick_user
    FILE="$DIR/$LOGIN_USER"
    [[ -f "$FILE" ]] || die "no stored secret for $LOGIN_USER on '$NAME'. The owner runs: just instance set-login-secret --instance $NAME --user $LOGIN_USER"
    # Dev images only: checked before the secret is sent anywhere (the guest checks again).
    "$RUN" --instance "$NAME" -- "test -f $DEV_MARKER" </dev/null >/dev/null 2>&1 \
      || die "'$NAME' is not running a development image (no $DEV_MARKER); auth-prompt refuses."
    echo "Waiting up to ${WAIT}s for $LOGIN_USER's administrator prompt on $NAME${EXPECT:+ (expecting $EXPECT)}..." >&2
    set +e
    QGA_STDIN=1 "$RUN" --instance "$NAME" -- \
      "os-cfg ui auth-prompt --user $LOGIN_USER --password-stdin --wait $WAIT${EXPECT:+ --expect $EXPECT}" <"$FILE"
    code=$?
    set -e
    case "$code" in 0|1|2|3) exit "$code" ;; *) exit 1 ;; esac
    ;;
  clear-login-secret)
    if [[ -n "$LOGIN_USER" ]]; then rm -f "$DIR/$LOGIN_USER"; echo "Removed $LOGIN_USER's login secret for $NAME."
    else rm -rf "$DIR"; echo "Removed every login secret for $NAME."; fi
    ;;
  *) usage 2 ;;
esac
