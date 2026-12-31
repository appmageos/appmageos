#!/bin/sh
# Stands before os-cfg while one of the older live scripts runs, and writes down what the script really did, one line
# per call: kind, how it ended, the window it was aimed at, what was run. The call itself goes through unchanged.
# scripts/lib/live-ran.mjs reads the lines. Put there and removed by test-apps-live.mjs.
here="$(dirname "$0")"
PATH="$(printf '%s' "$PATH" | sed "s|^$here:||")"
code="" file=""
case "${1:-} ${2:-}" in
  "ui batch"|"ui eval") file="${3:-}"; [ -f "$file" ] && code="$(base64 -w0 < "$file")" ;;
esac
os-cfg "$@"
status=$?
case "${1:-} ${2:-}" in
  "ui semantic") printf '%s\t%s\t%s\t%s\n' "${4:-}" "$status" "$(printf '%s' "${3:-}" | base64 -w0)" "${5:-}" >> "$here/ran.log" ;;
  "ui batch"|"ui eval") printf 'screen\t%s\t\t%s\n' "$status" "$code" >> "$here/ran.log" ;;
  "rpc call") printf 'rpc\t%s\t\t%s\n' "$status" "${3:-}" >> "$here/ran.log" ;;
esac
exit "$status"
