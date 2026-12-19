#!/bin/bash
# Show deep-capture events at/after a timestamp prefix, kinds + short data.
F=/run/user/1000/appmage/whatsapp/wa-deep.jsonl
SINCE="${1:-2026-09-01T20:28}"
python3 - "$F" "$SINCE" <<'PY'
import json, sys
f, since = sys.argv[1], sys.argv[2]
kinds = {}
rows = []
for line in open(f):
    try:
        r = json.loads(line)
    except Exception:
        continue
    if r.get("t", "") < since:
        continue
    k = r.get("kind", "?")
    kinds[k] = kinds.get(k, 0) + 1
    s = json.dumps(r.get("data"), ensure_ascii=False)
    rows.append(f"{r.get('t','')[11:]} {k}: {s[:200]}")
print("=== kind tally since", since, "===")
for k, v in sorted(kinds.items(), key=lambda x: -x[1]):
    print(f"{v:5d}  {k}")
print("\n=== rows ===")
for row in rows[-80:]:
    print(row)
PY
