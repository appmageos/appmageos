#!/usr/bin/env bash
# The real editors in a real browser: every Writer format, and a spreadsheet by keyboard; used, saved and compared. Needs bun, node and Chrome (CHROME), and
# FileManagerRpc transpiled (node scripts/transpile-rpcs.mjs). OFFICE_ROOT tests another copy of the app.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
port="${PORT:-$((48500 + RANDOM % 400))}"
pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; done; rm -rf "$work" 2>/dev/null || { sleep 2; rm -rf "$work" || true; }; }   # the browser's helpers can still write for a moment
trap cleanup EXIT
cp "$here"/../../fixtures/foreign/{plain-l*.docx,report-rich.docx,plain-list.xlsx,budget-rich.xlsx,pointing.xlsx,references.xlsx,agreement*.pdf} "$work/"
bun "$here/serve.mjs" "$work" "$port" & pids+=($!)
"${CHROME:-google-chrome}" --headless=new --no-first-run --disable-gpu --remote-debugging-port=$((port + 1)) --user-data-dir="$work/profile" --window-size=1300,900 about:blank 2>/dev/null & pids+=($!)
for _ in $(seq 150); do curl -fs "http://127.0.0.1:$((port + 1))/json/version" >/dev/null && curl -fs "http://127.0.0.1:$port/" >/dev/null && break; sleep 0.2; done
failed=0
for name in plain-lines plain-lines-no-lists; do   # a document with list definitions of its own, and one without any
  echo "== $name"
  node "$here/writer.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work/$name.docx" || failed=1
done
echo "== spreadsheet"
node "$here/spreadsheet.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work/plain-list.xlsx" || failed=1
echo "== printing, comments and the ribbon"
node "$here/print.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== formulas, sorting and filtering"
node "$here/table.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== rows and columns"
node "$here/lines.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== references to tables, other workbooks and newer functions"
node "$here/references.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== highlights, drawings and notes in a PDF"
node "$here/pdf.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== a PDF in the preview of Files"
node "$here/files-preview.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== the editor's words, and ribbons in a narrow window"
node "$here/words.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== the Assistant in spreadsheets and PDFs"
node "$here/commands.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== the Assistant changes documents, spreadsheets and PDFs"
node "$here/everyday.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== page and column breaks after saving"
node "$here/breaks.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== by hand, as the live script does it"
node "$here/by-hand.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== headings, as chosen, saved and opened again"
node "$here/styles.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== recovery"
node "$here/recovery.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== a file for another app"
node "$here/elsewhere.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== contents the editor can't keep"
node "$here/losses.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
echo "== text outside the paper"
node "$here/cut.mjs" "http://127.0.0.1:$port/" "http://127.0.0.1:$((port + 1))" "$work" || failed=1
exit "$failed"
