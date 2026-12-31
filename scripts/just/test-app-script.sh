#!/usr/bin/env bash
# One app's own live script (subsystems/web-runtime/apps/<app>/tests/live/*.live.mjs) on an instance.
# `just test-apps-live` runs these; call it directly while writing one.
# The script runs as root there, so its files go into a new folder that only root can enter, one per run, removed at the
# end. Pictures of failures come here first (APPMAGE_LIVE_PICTURES_HOME, else .runtime/app-live/pictures).
set -euo pipefail
if [[ $# -lt 3 || $# -gt 4 || "$1" == "--help" ]]; then
  echo 'Usage: just test-app-script <instance> <uid> <app folder>/tests/live/<name>.live.mjs [app id]'
  echo 'The app id is for a script that several apps share.'
  echo 'Needs the instance for itself while it runs. The script cleans up after itself.'
  exit 2
fi
instance="$1" uid="$2" script="$3" app_id="${4:-}"
[[ -z "$app_id" || "$app_id" =~ ^[a-z]+(-[a-z]+)*(\.[A-Za-z0-9]+)*$ ]] || { echo "Not an app id or a part of the script: $app_id" >&2; exit 2; }
[[ "$uid" =~ ^[0-9]+$ ]] || { echo "The UID must be a number" >&2; exit 2; }
[[ "$script" =~ ^[a-z0-9-]+/tests/live/[a-z0-9-]+\.live\.mjs$ ]] || { echo "Not an app's live script: $script" >&2; exit 2; }
# The private folder of a portal made for tests, on the instance (App Center's store jobs); without it they are not run.
store="${APPMAGE_LIVE_STORE:-}"
[[ -z "$store" || "$store" =~ ^(/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$ ]] || { echo "Not a folder on the instance: $store" >&2; exit 2; }
source_file="subsystems/web-runtime/apps/$script"
[[ -f "$source_file" ]] || { echo "No such script: $source_file" >&2; exit 2; }

folder="" built="$(mktemp -d)"
finish() {
  local status=$? home="${APPMAGE_LIVE_PICTURES_HOME:-.runtime/app-live/pictures}" picture
  trap - EXIT
  rm -rf -- "$built"
  [[ -n "$folder" ]] || exit "$status"
  while read -r picture; do
    [[ "$picture" =~ ^[A-Za-z0-9.-]+\.png$ ]] || continue
    mkdir -p -m 700 "$home"
    just pull --instance "$instance" "$folder/pictures/$picture" "$home" >&2 </dev/null || echo "Picture not fetched: $picture" >&2
  done < <(just run --instance "$instance" -- "ls $folder/pictures" 2>/dev/null </dev/null || true)
  if ! just run --instance "$instance" -- "rm -rf $folder" >&2; then
    echo "Not removed on $instance: $folder" >&2
    [[ "$status" -ne 0 ]] || status=1
  fi
  exit "$status"
}
trap finish EXIT
made="$(just run --instance "$instance" -- 'mktemp -d /tmp/appmage-live-XXXXXXXXXX' | tail -n 1)"
[[ "$made" =~ ^/tmp/appmage-live-[A-Za-z0-9]{10}$ ]] || { echo "No folder of its own on $instance" >&2; exit 1; }
folder="$made"
just run --instance "$instance" -- "mkdir -m 700 $folder/pictures" >&2
# The libraries every script needs, and the others in scripts/test that this one imports ("./<name>.mjs").
mapfile -t helpers < <(printf '%s\n' appmage-live-lib live-app real-hands; sed -nE 's#^import .* from "\./([a-z0-9-]+)\.mjs";$#\1#p' "$source_file")
mapfile -t helpers < <(printf 'scripts/test/%s.mjs\n' "${helpers[@]}" | sort -u)
beside=()
for file in "${helpers[@]}"; do
  just write --instance "$instance" "$folder/$(basename "$file")" "$file" >&2
  beside+=(--external "*$(basename "$file")")   # a pattern: bun would look for an exact relative path here
done
# What it imports from its own app ("../helpers/<name>.js") is built into the script itself.
bun build "$source_file" --target=bun "${beside[@]}" --outfile "$built/$(basename "$source_file")" >&2
just write --instance "$instance" "$folder/$(basename "$source_file")" "$built/$(basename "$source_file")" >&2
command_line="APPMAGE_LIVE_PICTURES=$folder/pictures${store:+ APPMAGE_LIVE_STORE=$store} bun $folder/$(basename "$source_file") $uid${app_id:+ $app_id}"
if [[ -n "${APPMAGE_LIVE_PASSWORD:-}" ]]; then
  # The administrator dialogs that the script announces are answered from here (live-password.sh).
  [[ -z "${APPMAGE_LIVE_DETACHED:-}" ]] || { echo "APPMAGE_LIVE_PASSWORD needs a script that isn't detached" >&2; exit 2; }
  { just run --instance "$instance" -- "$command_line" 2>&1 >&3 3>&- | bash scripts/just/live-password.sh "$instance" >&2; } 3>&1
elif [[ -z "${APPMAGE_LIVE_DETACHED:-}" ]]; then
  just run --instance "$instance" -- "$command_line"
else
  # A script that takes the network away from a computer reached over it: it runs there by itself and is asked for its end.
  unit="appmage-live-${folder##*-}"
  just run --instance "$instance" -- "systemd-run --quiet --unit=$unit --setenv=HOME=/root --property=StandardOutput=file:$folder/out --property=StandardError=file:$folder/out sh -c '$command_line; echo \$? > $folder/end'" >&2
  for ((tries = 0; tries < 180; tries++)); do
    sleep 10
    ended="$(just run --instance "$instance" -- "cat $folder/end 2>/dev/null || true" 2>/dev/null </dev/null | tail -n 1 || true)"
    [[ "$ended" =~ ^[0-9]+$ ]] && break
  done
  just run --instance "$instance" -- "cat $folder/out"
  [[ "${ended:-}" == 0 ]]
fi
