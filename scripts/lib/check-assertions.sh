#!/usr/bin/env bash
# Shared read-only build-check assertion; no shell-option or caller-state changes.
# An inverted `! grep` does not fail an errexit script. Return an explicit
# failure for a match, and preserve read/regex errors instead of treating them
# as successful absence. Call directly, not from an inverted/conditional list.
reject_grep_match() {
  local result
  if grep "$@"; then
    printf 'check assertion: unexpected match for grep' >&2
    printf ' %q' "$@" >&2
    printf '\n' >&2
    return 1
  else
    result=$?
    [[ "$result" -eq 1 ]] || return "$result"
  fi
}
