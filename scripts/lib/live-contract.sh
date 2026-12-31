#!/usr/bin/env bash
# Runs an app's live contract on an instance: run_live_contract <instance> <main.mjs> <helper.mjs...> -- <arguments>
# The script runs as root there, so its files lie in a new folder that only root can enter, one per run, removed at the end.
run_live_contract() {
  local instance="$1" main="$2" folder file status=0
  shift
  folder="$(just run --instance "$instance" -- 'mktemp -d /tmp/appmage-live-XXXXXXXXXX' | tail -n 1)"
  [[ "$folder" =~ ^/tmp/appmage-live-[A-Za-z0-9]{10}$ ]] || { echo "No folder of its own on $instance" >&2; return 1; }
  while [[ $# -gt 0 && "$1" != "--" ]]; do
    file="$1"; shift
    just write --instance "$instance" "$folder/${file##*/}" "scripts/test/$file" >&2 || { status=1; break; }
  done
  while [[ $# -gt 0 && "$1" != "--" ]]; do shift; done
  [[ $# -eq 0 ]] || shift
  [[ $status -ne 0 ]] || just run --instance "$instance" -- bun "$folder/$main" "$@" || status=$?
  just run --instance "$instance" -- rm -rf "$folder" >&2 || { echo "Not removed on $instance: $folder" >&2; status=1; }
  return "$status"
}
