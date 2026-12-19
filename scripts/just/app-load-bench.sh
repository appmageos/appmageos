#!/usr/bin/env bash
# APP-BUNDLES: app start-up benchmark (cold launch and warm reload), with module request counts,
# and the prebuilt-bundle prototype's build step. Run under a test reservation of the instance.
# Usage:
#   just app-load-bench --instance <name> [--uid 1000] [--apps id,id] [--runs 5]
#                       [--prebuilt on|off|keep] [--dump-urls] [--label <name>]
#   just app-load-bench --instance <name> --build-bundles <urls.json>
#       Builds /prebuilt/<route>.js in the instance with its own Bun (scripts/perf/app-bundle-build.mjs);
#       urls.json is {"<route>": [module URLs]} (from a --dump-urls run: see --urls-from).
#   just app-load-bench --urls-from <bench-result.json>   (prints urls.json from a --dump-urls run)
#   just app-load-bench --instance <name> --remove-bundles
# Results: .runtime/app-load-bench/<instance>/<label>-<time>.json
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
instance=""; label="run"; build=""; remove=""; urls_from=""; guest_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;;
    --label) label="$2"; shift 2 ;;
    --build-bundles) build="$2"; shift 2 ;;
    --remove-bundles) remove=1; shift ;;
    --urls-from) urls_from="$2"; shift 2 ;;
    --uid|--apps|--runs|--prebuilt|--settle) guest_args+=("$1" "$2"); shift 2 ;;
    --dump-urls) guest_args+=("$1"); shift ;;
    *) echo "app-load-bench: unknown option $1" >&2; exit 2 ;;
  esac
done
if [[ -n "$urls_from" ]]; then
  python3 - "$urls_from" <<'EOF'
import json, sys
data = json.load(open(sys.argv[1]))
routes = {"org.appmage.Settings": "/settings", "org.appmage.Files": "/files", "org.appmage.Mail": "/mail", "org.appmage.Agent": "/agent"}
out = {}
for app_id, entry in data["apps"].items():
    urls = []
    for run in entry.get("cold", []) + entry.get("warm", []):
        for url in run.get("urls") or []:
            if url not in urls:
                urls.append(url)
    if urls:
        out[routes.get(app_id) or "/" + app_id.split(".")[-1].lower()] = urls
print(json.dumps(out))
EOF
  exit 0
fi
[[ -n "$instance" ]] || { echo 'Usage: just app-load-bench --instance <name> [options]' >&2; exit 2; }
prebuilt_dir=/usr/share/appmage/web-runtime/apps/system-ui-server/src/client/prebuilt
if [[ -n "$remove" ]]; then
  just run --instance "$instance" -- rm -rf "$prebuilt_dir"
  exit 0
fi
if [[ -n "$build" ]]; then
  just write --instance "$instance" /tmp/app-bundle-build.mjs "$root/scripts/perf/app-bundle-build.mjs" >/dev/null
  just write --instance "$instance" /tmp/app-bundle-urls.json "$build" >/dev/null
  just run --instance "$instance" -- /usr/bin/bun /tmp/app-bundle-build.mjs --root /usr/share/appmage/web-runtime --urls /tmp/app-bundle-urls.json --out "$prebuilt_dir"
  exit 0
fi
out_dir="$root/.runtime/app-load-bench/$instance"
mkdir -p "$out_dir"
out="$out_dir/$label-$(date +%Y%m%d-%H%M%S).json"
just write --instance "$instance" /tmp/app-load-bench-guest.py "$root/scripts/perf/app-load-bench-guest.py" >/dev/null
just run --instance "$instance" -- python3 /tmp/app-load-bench-guest.py "${guest_args[@]}" | grep '^{' | tail -1 > "$out"
[[ -s "$out" ]] || { echo "app-load-bench: no result from the guest" >&2; exit 2; }
echo "result: $out"
python3 - "$out" <<'EOF'
import json, sys
data = json.load(open(sys.argv[1]))
print(f"prebuilt={data['prebuilt']} load={data['load']}")
print(f"{'app':24} {'coldN':>5} {'launch':>7} {'load':>6} {'mods':>5} {'reqs':>5} | {'warmN':>5} {'load':>6} {'mods':>5} {'reqs':>5}")
for app_id, entry in data["apps"].items():
    s = entry.get("summary") or {}
    note = entry.get("skipped") or entry.get("error") or ""
    print(f"{app_id:24} {s.get('coldN', 0):>5} {str(s.get('coldLaunchMs')):>7} {str(s.get('coldLoadMs')):>6} {str(s.get('coldModuleRequests')):>5} {str(s.get('coldRequests')):>5} | "
          f"{s.get('warmN', 0):>5} {str(s.get('warmLoadMs')):>6} {str(s.get('warmModuleRequests')):>5} {str(s.get('warmRequests')):>5} {note}")
EOF
