#!/usr/bin/env bash
# instance-login.sh -- log a user in on a dev instance without a person at the
# keyboard, so agents are not stopped by a reboot or logout. Behind:
#
#   just instance set-login-secret --instance <name> --user <user>   (prompts; you type the password)
#   just instance login --instance <name> [--user <user>] [--switch] [--timeout <ms>]
#   just instance clear-login-secret --instance <name> [--user <user>]
#   just instance unlock --instance <name> [--user <user>]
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
#   On a release image the password is typed into the login screen as for unlock (no --switch there).
#   Another user logged in -> refuses; --switch logs them out first (their
#   unsaved work is lost).
#
# unlock (dev and release images): ends the lock screen with the same stored secret. The
# password is typed into the lock screen's own field with a virtual keyboard
# (scripts/lib/instance-type-secret-guest.py, root only), after checking that this field has the
# keyboard. One attempt; not locked -> succeeds without typing.
#
# auth-prompt: answers the open
# administrator password dialog on the instance with the same stored secret,
# so demo recordings and tests do not wait for a person. The real dialog still
# shows; the password is typed into its own field and its own Continue button
# is clicked (os-cfg ui auth-prompt, shell dialog_automation.rs). Refuses: an
# instance not listed in .runtime/agent-login-instances.txt, no stored secret, a
# prompt for another user, or --expect matching none of its action ids.
# Waits up to --wait seconds (default 30) for the prompt to appear.
# A release image can't say which dialog is open, so there it takes two steps. The first saves a picture of the
# screen and sends no password. Look at the picture; then run it again with what the dialog says:
#   --look <id> --requester "<the app that asks>" --purpose "<what for>"
# Only the administrator dialog for that user, in English. It refuses when the dialog doesn't say that, when the
# look is older than 5 minutes or was used, when the dialog or the screen changed since, and when the field loses
# the keyboard while typing.
#
#   just instance wallet-prompt --instance <name> [--user <user>] [--wait <s>] --entry "<name of the entry>"
# wallet-prompt (development images only): answers Wallet's own "Confirm it's you" with the same stored secret, for a test
# that shows or copies the made-up password of an entry it made itself. It types with the virtual keyboard into
# Wallet's own field, after checking that Wallet asks about exactly this entry, in English. One attempt.
#
# Exit codes: 0 success / authorized, 1 login or authentication failed,
# 2 bad usage / refused / no stored secret, 3 auth-prompt and wallet-prompt: nothing pending.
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

usage() { sed -n '2,53p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }
die() { echo "Error: $*" >&2; exit "${2:-2}"; }

ACTION="${1:-}"; shift || true
NAME=""; LOGIN_USER=""; SWITCH=""; TIMEOUT="90000"; WAIT="30"; EXPECT=""; LOOK=""; REQUESTER=""; PURPOSE=""; ENTRY=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance|--name) NAME="${2:-}"; shift 2 ;;
    --user) LOGIN_USER="${2:-}"; shift 2 ;;
    --switch) SWITCH="--switch"; shift ;;
    --timeout) TIMEOUT="${2:-}"; shift 2 ;;
    --wait) WAIT="${2:-}"; shift 2 ;;
    --expect) EXPECT="${2:-}"; shift 2 ;;
    --look) LOOK="${2:-}"; shift 2 ;;
    --requester) REQUESTER="${2:-}"; shift 2 ;;
    --purpose) PURPOSE="${2:-}"; shift 2 ;;
    --entry) ENTRY="${2:-}"; shift 2 ;;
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
[[ -z "$LOOK" || "$LOOK" =~ ^[0-9a-f]{16}$ ]] || die "--look is the id that the first step printed."
DIR="$SECRETS/$NAME"
LOOKS="${APPMAGE_AUTH_LOOK_DIR:-$ROOT_DIR/.runtime/auth-look}"

stored_users() { [[ -d "$DIR" ]] && find "$DIR" -maxdepth 1 -type f -printf '%f\n' | sort || true; }

pick_user() {
  [[ -n "$LOGIN_USER" ]] && return 0
  local users; users="$(stored_users)"
  local count; count="$(grep -c . <<<"$users" || true)"
  [[ "$count" -eq 1 ]] || die "$( [[ "$count" -eq 0 ]] && echo "no login secret stored for '$NAME'. Run: just instance set-login-secret --instance $NAME --user <user>" || echo "several users stored for '$NAME' ($(tr '\n' ' ' <<<"$users")); pass --user")"
  LOGIN_USER="$users"
}

require_authorized() {
  local allowed authorized=""
  for allowed in "${AUTHORIZED_INSTANCES[@]}"; do [[ "$NAME" == "$allowed" ]] && authorized=1; done
  [[ -n "$authorized" ]] || die "'$NAME' is not an authorized dev instance (${AUTHORIZED_INSTANCES[*]}); $ACTION refuses."
  pick_user
  FILE="$DIR/$LOGIN_USER"
  [[ -f "$FILE" ]] || die "no stored secret for $LOGIN_USER on '$NAME'. The owner runs: just instance set-login-secret --instance $NAME --user $LOGIN_USER"
}

image_kind() {
  "$RUN" --instance "$NAME" -- "if test -f $DEV_MARKER; then echo image:dev; else echo image:release; fi" </dev/null 2>/dev/null \
    | grep -o 'image:[a-z]*' | tail -1 || true
}

# Types the stored password with a virtual keyboard on the instance and ends with the guest's exit code.
# The program goes along as text (it holds no secret); only the password uses stdin.
on_instance() {
  local program
  program="$(base64 -w0 "$ROOT_DIR/scripts/lib/instance-type-secret-guest.py")"
  "$RUN" --instance "$NAME" -- \
    "python3 -I -c 'import base64,sys; SOURCE=base64.b64decode(sys.argv.pop(1)).decode(); exec(SOURCE)' $program $*"
}

type_secret() {
  local code
  set +e
  QGA_STDIN=1 on_instance "$ACTION" "$LOGIN_USER" "$@" <"$FILE"
  code=$?
  set -e
  case "$code" in 0|1|2|3) exit "$code" ;; *) exit 1 ;; esac
}

# Step 1 on a release image: a picture for the one who answers. No password goes anywhere.
save_look() {
  local code id
  umask 077
  mkdir -p "$LOOKS"
  ANSWER="$(mktemp "$LOOKS/.look-XXXXXX")"
  trap 'rm -f "$ANSWER"' EXIT
  set +e
  on_instance look "$LOGIN_USER" "$WAIT" </dev/null >"$ANSWER"
  code=$?
  set -e
  if [[ "$code" -ne 0 ]]; then cat "$ANSWER"; case "$code" in 2|3) exit "$code" ;; *) exit 1 ;; esac; fi
  id="$(jq -r '.look // empty' "$ANSWER")"
  [[ "$id" =~ ^[0-9a-f]{16}$ ]] || die "no picture came back; nothing was typed."
  find "$LOOKS" -maxdepth 1 -type f -regextype posix-extended -regex ".*/${NAME//./\\.}-[0-9a-f]{16}\\.png" -delete
  jq -r '.picture' "$ANSWER" | base64 -d >"$LOOKS/$NAME-$id.png"
  echo "Nothing was typed. Look at this picture: $LOOKS/$NAME-$id.png"
  echo "If the dialog is the one you opened, run this within 5 minutes, with the dialog's own words:"
  echo "  just instance auth-prompt --instance $NAME --user $LOGIN_USER --look $id --requester \"<the app that asks>\" --purpose \"<what for>\""
  exit 2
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
    # A release image refuses scripted access to its login page; there the password is typed (owner's allow-list only).
    if [[ -z "$SWITCH" && "$(image_kind)" == image:release ]]; then require_authorized; type_secret; fi
    QGA_STDIN=1 "$ROOT_DIR/scripts/just/run.sh" --instance "$NAME" -- \
      "os-cfg ui login --user $LOGIN_USER --password-stdin --timeout $TIMEOUT $SWITCH" <"$FILE" || exit 1
    ;;
  unlock)
    require_authorized
    type_secret
    ;;
  auth-prompt)
    require_authorized
    # Asked before the secret is sent anywhere (the guest checks again). An instance that doesn't answer is not a release image.
    image="$(image_kind)"
    [[ -n "$image" ]] || die "'$NAME' does not answer; auth-prompt refuses."
    if [[ "$image" == image:release ]]; then
      [[ -z "$EXPECT" ]] || die "'$NAME' runs a release image, where the dialog's action id can't be read; leave --expect out."
      [[ -n "$LOOK" ]] || save_look
      [[ -n "$REQUESTER" && -n "$PURPOSE" ]] || die "say what the dialog says: --requester \"<the app that asks>\" --purpose \"<what for>\"."
      [[ -s "$LOOKS/$NAME-$LOOK.png" ]] || die "there is no picture $LOOK of '$NAME'; run it without --look first."
      trap 'rm -f "$LOOKS/$NAME-$LOOK.png"' EXIT  # it can show private things
      type_secret "$(jq -cn --arg look "$LOOK" --arg requester "$REQUESTER" --arg purpose "$PURPOSE" '$ARGS.named' | base64 -w0)"
    fi
    [[ -z "$LOOK$REQUESTER$PURPOSE" ]] || die "--look, --requester and --purpose are for release images; use --expect on '$NAME'."
    echo "Waiting up to ${WAIT}s for $LOGIN_USER's administrator prompt on $NAME${EXPECT:+ (expecting $EXPECT)}..." >&2
    set +e
    QGA_STDIN=1 "$RUN" --instance "$NAME" -- \
      "os-cfg ui auth-prompt --user $LOGIN_USER --password-stdin --wait $WAIT${EXPECT:+ --expect $EXPECT}" <"$FILE"
    code=$?
    set -e
    case "$code" in 0|1|2|3) exit "$code" ;; *) exit 1 ;; esac
    ;;
  wallet-prompt)
    [[ -n "$ENTRY" ]] || die "say which entry Wallet asks about: --entry \"<its name>\"."
    require_authorized
    [[ "$(image_kind)" == image:dev ]] || die "'$NAME' is not a development image, or does not answer; wallet-prompt refuses."
    echo "Waiting up to ${WAIT}s for Wallet's question about '$ENTRY' on $NAME..." >&2
    type_secret "$(jq -cn --arg entry "$ENTRY" --argjson wait "$WAIT" '$ARGS.named' | base64 -w0)"
    ;;
  clear-login-secret)
    if [[ -n "$LOGIN_USER" ]]; then rm -f "$DIR/$LOGIN_USER"; echo "Removed $LOGIN_USER's login secret for $NAME."
    else rm -rf "$DIR"; echo "Removed every login secret for $NAME."; fi
    ;;
  *) usage 2 ;;
esac
