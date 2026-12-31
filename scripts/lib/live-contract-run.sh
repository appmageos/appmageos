# Sourced by the test-*-live.sh scripts: runs one of scripts/test/*-live-contract.mjs on an instance.
# It runs as root there, so its files go into a new folder that only root can enter, one per run, removed at the end.
#   run_live_contract <instance> <script name> "<more files>" [arguments of the script...]
run_live_contract() {
  local instance="$1" script="$2" more="$3" made file status=0
  shift 3
  made="$(just run --instance "$instance" -- 'mktemp -d /tmp/appmage-live-XXXXXXXXXX' | tail -n 1)"
  [[ "$made" =~ ^/tmp/appmage-live-[A-Za-z0-9]{10}$ ]] || { echo "No folder of its own on $instance" >&2; return 1; }
  for file in appmage-live-lib owned-app-fixture live-contract-window real-hands $more "$script"; do
    just write --instance "$instance" "$made/$file.mjs" "scripts/test/$file.mjs" >&2 || { status=1; break; }
  done
  if [[ "$status" -eq 0 ]]; then just run --instance "$instance" -- bun "$made/$script.mjs" "$@" || status=$?; fi
  just run --instance "$instance" -- rm -rf "$made" >&2 || { echo "Not removed on $instance: $made" >&2; [[ "$status" -ne 0 ]] || status=1; }
  return "$status"
}
