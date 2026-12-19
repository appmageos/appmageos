#!/usr/bin/env bash
# instance-args.sh -- shared `--instance <name>` extraction for
# run.sh/write.sh/logs.sh. Sourced, not executed.
#
# Handles the two invocation shapes these scripts see:
#  - real, already-safe argv (direct/manual calls, or one script
#    calling another directly, e.g. logs.sh -> run.sh): multiple
#    separate arguments, e.g. ("--instance" "laptop" "--" "hostnamectl").
#  - ONE flattened string forwarded by a `just` recipe, e.g.
#    "--instance laptop -- hostnamectl; rm -rf /". `just`'s variadic
#    {{args}} substitution does NO shell-quoting of its own (confirmed
#    live via `just --dry-run`: an unquoted {{args}} containing `;`/`|`
#    gets spliced straight into the recipe's own shell command line --
#    confirmed live this actually ran the tail half of a command on the
#    machine running `just` itself instead of the intended remote
#    hardware). The Justfile recipes for run/write/logs wrap {{args}}
#    in quotes specifically so this whole blob arrives here as ONE
#    opaque argument instead of being re-split and re-interpreted by
#    the recipe's own shell first. This function is the one place that
#    turns it back into (name, remainder) safely.
#
# Sets INSTANCE_NAME and INSTANCE_REMAINDER (a single string). Callers
# that need further tokens (write.sh's two paths, logs.sh's unit/flags)
# split it themselves with `read -ra` -- fine for those, since none of
# their tokens are expected to contain spaces or shell metacharacters
# needing grouping. run.sh instead keeps it as ONE opaque command and
# must NOT re-split it -- that's exactly the injection case this exists
# to prevent.
#
# Returns 0 with INSTANCE_NAME/INSTANCE_REMAINDER set, 1 if no
# `--instance <name>` could be found, 2 if -h/--help was requested.
instance_args_parse() {
  INSTANCE_NAME=""
  INSTANCE_REMAINDER=""
  if [[ $# -eq 1 ]]; then
    local raw="$1"
    [[ "$raw" == "-h" || "$raw" == "--help" ]] && return 2
    if [[ "$raw" =~ ^--instance[[:space:]]+([^[:space:]]+)[[:space:]]*(.*)$ ]]; then
      INSTANCE_NAME="${BASH_REMATCH[1]}"
      INSTANCE_REMAINDER="${BASH_REMATCH[2]}"
      return 0
    fi
    return 1
  fi
  # Real, already-safe multi-argv (direct/internal call, no `just`
  # flattening involved) -- parse normally. Re-joining the remainder
  # tokens with a real space is safe here specifically because ssh
  # itself would join multiple trailing argv elements with spaces
  # before sending them to the remote shell anyway, so this is a no-op
  # for correctness, not a new flattening risk.
  local -a rest=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --instance) INSTANCE_NAME="$2"; shift 2 ;;
      -h|--help) return 2 ;;
      *) rest+=("$1"); shift ;;
    esac
  done
  INSTANCE_REMAINDER="${rest[*]}"
  return 0
}
