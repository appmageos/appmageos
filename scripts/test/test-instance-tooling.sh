#!/usr/bin/env bash
# test-instance-tooling.sh -- regression coverage for the instance-tooling
# argument-parsing surface (scripts/lib/instance-args.sh, run.sh, write.sh,
# logs.sh). See project/tasks/backlog/TASK-162.
#
# Scope of THIS file: the argument-flattening bug found live 2026-09-06
# (`just`'s variadic {{args}} does zero shell-quoting -- an unquoted
# {{args}} containing `;`/`|`/`&&` gets spliced straight into the recipe's
# own shell command line, so `just run --instance X -- "a; b"` ran `a`
# through run.sh and then ran `b` as a SEPARATE command on whatever host
# is running `just` itself, not the intended remote). This is fast,
# needs no VM/hardware, and runs in ordinary CI.
#
# NOT yet covered here (tracked as remaining TASK-162 scope, needs a real
# or mocked VM/hardware target to exercise for real): the full
# create->start->run->logs->stop->delete lifecycle for type=vm, and the
# connect/run/reconnect-after-drop path for type=hardware.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FAILURES=0

check() {
  local desc="$1" expected="$2" actual="$3"
  if [[ "$actual" == "$expected" ]]; then
    echo "ok - $desc"
  else
    echo "NOT OK - $desc"
    echo "    expected: $expected"
    echo "    actual:   $actual"
    FAILURES=$((FAILURES + 1))
  fi
}

# --- Justfile: {{args}} must go through quote() for run/write/logs ---
# (every other recipe: scripts/test/justfile-args-safety.test.mjs)
# A regression here means `just <recipe> --instance X -- "a; b"` would
# flatten back into running `b` locally instead of remotely -- this is
# the exact bug that motivated this whole file.
for recipe in run write logs; do
  dryrun="$(cd "$ROOT_DIR" && just --dry-run "$recipe" --instance X -- "a; b" 2>&1)"
  check "Justfile '$recipe' recipe quotes {{args}} (no local command injection)" \
    './scripts/just/'"$recipe"'.sh '"'"'--instance X -- a; b'"'"'' \
    "$dryrun"
done

# --- instance-args.sh: the shared parser itself ---
source "$ROOT_DIR/scripts/lib/instance-args.sh"

instance_args_parse "--instance laptop -- hostname; rm -rf /"
check "instance_args_parse: flattened blob -- name extracted" "laptop" "$INSTANCE_NAME"
check "instance_args_parse: flattened blob -- remainder kept as ONE opaque string (semicolon intact)" \
  "-- hostname; rm -rf /" "$INSTANCE_REMAINDER"

instance_args_parse --instance laptop -- hostnamectl
check "instance_args_parse: real multi-argv -- name extracted" "laptop" "$INSTANCE_NAME"
check "instance_args_parse: real multi-argv -- remainder" "-- hostnamectl" "$INSTANCE_REMAINDER"

if instance_args_parse --instance; then
  echo "NOT OK - instance_args_parse: missing name after --instance should not silently succeed"
  FAILURES=$((FAILURES + 1))
else
  echo "ok - instance_args_parse: missing name after --instance is rejected"
fi

# --- run.sh: end-to-end argument parsing without needing a real instance ---
# (fails at the "instance not found" stage, which proves parsing succeeded
# and it got as far as looking the name up -- that's what we're testing.)
out="$(bash "$ROOT_DIR/scripts/just/run.sh" --instance __nonexistent_instance__ -- "echo hi" 2>&1 || true)"
check "run.sh: reaches instance lookup (parses '--instance X -- cmd' correctly)" \
  "Error: instance '__nonexistent_instance__' not found. Run 'just instance list'." \
  "$out"

out="$(bash "$ROOT_DIR/scripts/just/run.sh" --instance laptop -- "" 2>&1 || true)"
if [[ "$out" == "Error: no command given."* ]]; then
  echo "ok - run.sh: rejects an empty command after --"
else
  echo "NOT OK - run.sh: rejects an empty command after --"
  echo "    got: $out"
  FAILURES=$((FAILURES + 1))
fi

echo
if [[ $FAILURES -eq 0 ]]; then
  echo "All instance-tooling argument-parsing checks passed."
  exit 0
else
  echo "$FAILURES check(s) failed."
  exit 1
fi
