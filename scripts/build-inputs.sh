#!/usr/bin/env bash
set -euo pipefail

# One place to see, check, refresh and record every external input that goes
# into an AppMageOS image build. Workflow:
# project/workflows/build-inputs-maintenance.md
#
#   build-inputs.sh report [--upstream]   show every input and where it is pinned
#   build-inputs.sh check                 fail if a cached input is stale
#   build-inputs.sh refresh-tools-tree    move the cached mkosi tools tree aside
#   build-inputs.sh record <out.json>     write the inputs of a build (provenance)
#
# Read-only except refresh-tools-tree (which needs sudo, because mkosi creates
# the tools tree as root) and record (which writes only <out.json>).

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

readonly DOCKERFILE="subsystems/web-runtime/shell/Dockerfile.build"
readonly TOOLS_TREE="${APPMAGE_TOOLS_TREE:-mkosi.tools}"
readonly TOOLS_MANIFEST="${APPMAGE_TOOLS_TREE:-mkosi.tools}.manifest"

# --- readers: each value is read from the file that actually pins it --------

arch_pin()        { grep -m1 -oE '^Mirror=.*repos/[0-9]{4}/[0-9]{2}/[0-9]{2}' mkosi.conf | grep -oE '[0-9]{4}/[0-9]{2}/[0-9]{2}$'; }
arch_keyring_version() { sed -nE 's/^readonly ARCH_KEYRING_VERSION="(.*)"$/\1/p' scripts/lib/arch-keyring.sh; }
builder_base()    { grep -m1 -oE '^FROM [^ ]+' "$DOCKERFILE" | cut -d' ' -f2; }
tools_pin()       { grep -m1 -oE '^ToolsTreeMirror=.*repos/[0-9]{4}/[0-9]{2}/[0-9]{2}' mkosi.conf | grep -oE '[0-9]{4}/[0-9]{2}/[0-9]{2}$'; }
builder_pin()     { grep -m1 -oE 'repos/[0-9]{4}/[0-9]{2}/[0-9]{2}' "$DOCKERFILE" | cut -d/ -f2-; }
script_default()  { grep -m1 -oE "\\\$\\{$2:-[^}]+\\}" "$1" | sed -E 's/.*:-(.*)\}/\1/'; }
bun_version()     { script_default scripts/fetch-bun.sh BUN_VERSION; }
desync_version()  { script_default scripts/fetch-desync.sh DESYNC_VERSION; }
llama_build()     { script_default scripts/fetch-llama-server.sh LLAMA_CPP_BUILD; }
silero_url()      { grep -m1 -oE 'RELEASE_URL="[^"]+"' scripts/fetch-silero-vad.sh | cut -d'"' -f2; }

mkosi_bin()       { command -v mkosi || true; }
mkosi_version()   { local b; b="$(mkosi_bin)"; [[ -n "$b" ]] && "$b" --version 2>/dev/null | awk '{print $2}' || echo "not installed"; }
mkosi_origin() {
  local b venv url
  b="$(mkosi_bin)"; [[ -n "$b" ]] || { echo "not installed"; return; }
  venv="$(dirname "$(dirname "$(readlink -f "$b")")")"
  url="$(cat "$venv"/lib/python3*/site-packages/mkosi-*.dist-info/direct_url.json 2>/dev/null || true)"
  if [[ -n "$url" ]]; then
    python3 -c 'import json,sys;d=json.loads(sys.argv[1]);v=d.get("vcs_info",{});print(d["url"]+" @ "+v.get("commit_id","?")[:12] if v else d["url"])' "$url"
  else
    echo "package index release"
  fi
}

# Tools tree cache: when it was built and which mirror it was built from.
tools_built() { [[ -e "$TOOLS_MANIFEST" ]] && date -r "$TOOLS_MANIFEST" +%Y/%m/%d || echo "absent"; }
tools_field() { [[ -e "$TOOLS_MANIFEST" ]] && python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get(sys.argv[2]))' "$TOOLS_MANIFEST" "$1" || echo "-"; }

# --- upstream lookups (only with --upstream; network, unauthenticated) ------

# Authenticated gh CLI when available (the anonymous API allows 60 requests/hour).
gh_get() { if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then gh api "$1" 2>/dev/null; else curl -sf --max-time 15 "https://api.github.com/$1"; fi; }
gh_latest() { gh_get "repos/$1/releases/latest" | python3 -c 'import json,sys;print(json.load(sys.stdin)["tag_name"])' 2>/dev/null || echo "?"; }
# llama.cpp releases are b#### builds (all flagged prerelease upstream); its "v1.x"
# tags are an empty nightly marker.
llama_latest() { gh_get "repos/ggml-org/llama.cpp/releases?per_page=20" | python3 -c 'import json,sys;print(next((r["tag_name"] for r in json.load(sys.stdin) if r["tag_name"].startswith("b")),"?"))' 2>/dev/null || echo "?"; }
arch_latest() {
  local y m
  y="$(date -u +%Y)"; m="$(date -u +%m)"
  curl -sf --max-time 10 "https://archive.archlinux.org/repos/$y/$m/" \
    | grep -oE 'href="[0-9]{2}/"' | tail -1 | grep -oE '[0-9]{2}' | sed "s#^#$y/$m/#" || echo "?"
}

# --- commands ----------------------------------------------------------------

cmd_report() {
  local upstream=0
  [[ "${1:-}" == "--upstream" ]] && upstream=1
  local -a rows=(
    "Arch package snapshot|$(arch_pin)|mkosi.conf Mirror=|just bump-archlinux-pin|$([[ $upstream == 1 ]] && arch_latest)"
    "Arch packager keys|$(arch_keyring_version)|scripts/lib/arch-keyring.sh|edit VERSION + SHA-256 there and in the container recipes|"
    "Shell builder snapshot|$(builder_pin)|$DOCKERFILE|(moves with bump-archlinux-pin)|"
    "Shell builder base image|$(builder_base | sed "s#.*/##" | cut -c1-30)...|$DOCKERFILE|edit FROM digest|"
    "Bun|$(bun_version)|scripts/fetch-bun.sh|edit VERSION + both SHA-256|$([[ $upstream == 1 ]] && gh_latest oven-sh/bun)"
    "desync|$(desync_version)|scripts/fetch-desync.sh|edit VERSION + SHA-256|$([[ $upstream == 1 ]] && gh_latest folbricht/desync)"
    "llama-server|$(llama_build)|scripts/fetch-llama-server.sh|edit BUILD + SHA-256|$([[ $upstream == 1 ]] && llama_latest)"
    "silero VAD model|checksum only|scripts/fetch-silero-vad.sh|edit SHA-256 if upstream changes|"
    "ClamAV signatures|fresh each build|scripts/fetch-clamav-signatures.sh|none (sigtool-verified)|"
    "mkosi|$(mkosi_version)|$(mkosi_origin)|pipx (see workflow)|"
    "mkosi tools tree|Arch $(tools_pin)|mkosi.conf ToolsTreeMirror= (cache built $(tools_built) from $(tools_field mirror))|moves with bump-archlinux-pin; then refresh-tools-tree|"
  )
  printf '%-26s %-22s %s\n' "INPUT" "PINNED" "SOURCE / HOW TO MOVE"
  local row name pinned source how latest
  for row in "${rows[@]}"; do
    IFS='|' read -r name pinned source how latest <<<"$row"
    printf '%-26s %-22s %s\n' "$name" "$pinned" "$source"
    printf '%-26s %-22s   move: %s%s\n' "" "" "$how" "${latest:+   (upstream latest: $latest)}"
  done
}

cmd_check() {
  local failed=0 pin built cached_mirror
  pin="$(arch_pin)"
  [[ ! "$pin" < "$(builder_pin)" ]] || { echo "FAIL: Arch pin $pin is older than the shell builder pin $(builder_pin); use just bump-archlinux-pin." >&2; failed=1; }
  pin="$(tools_pin)"
  [[ "$pin" == "$(builder_pin)" ]] || { echo "FAIL: mkosi tools tree pin $pin (ToolsTreeMirror= in mkosi.conf) != shell builder pin $(builder_pin); use just bump-archlinux-pin." >&2; failed=1; }

  built="$(tools_built)"
  cached_mirror="$(tools_field mirror)"
  if [[ "$built" == "absent" ]]; then
    echo "ok:   mkosi tools tree absent; mkosi will build a fresh one from Arch $(tools_pin)."
  elif [[ "$cached_mirror" != *"/repos/$pin"* ]]; then
    echo "FAIL: cached mkosi tools tree (built $built) is not from the Arch snapshot $pin (mirror: $cached_mirror)." >&2
    echo "      Its keyring may not verify the pinned packages ('required key missing from keyring')." >&2
    echo "      Run: just build-inputs refresh-tools-tree" >&2
    failed=1
  else
    echo "ok:   mkosi tools tree built $built from Arch snapshot $pin."
  fi
  [[ "$(mkosi_origin)" == *" @ "* ]] && echo "warn: mkosi is a git checkout ($(mkosi_origin)), not a tagged release."
  return "$failed"
}

cmd_refresh_tools_tree() {
  if pgrep -f "mkosi.*--profile" >/dev/null; then
    echo "An mkosi build is running; refusing to move its tools tree. Retry after it finishes." >&2
    exit 1
  fi
  if [[ ! -e "$TOOLS_TREE" && ! -e "$TOOLS_MANIFEST" ]]; then
    echo "No cached tools tree; the next build creates a fresh one."
    return
  fi
  # Moved, not deleted: recoverable until the next build is known good.
  local dest=".runtime/stale-tools-tree-$(tools_built | tr / -)"
  sudo mkdir -p "$dest"
  sudo mv "$TOOLS_TREE" "$TOOLS_MANIFEST" "$dest/" 2>/dev/null || sudo mv "$TOOLS_TREE" "$dest/"
  echo "Moved the cached tools tree to $dest. The next build creates a fresh one."
  echo "Delete $dest (sudo rm -rf) once that build succeeds."
}

cmd_record() {
  local out="${1:?usage: build-inputs.sh record <out.json>}"
  local manifest_sha="-"
  [[ -r "$TOOLS_MANIFEST" ]] && manifest_sha="$(sha256sum "$TOOLS_MANIFEST" | cut -d' ' -f1)"
  python3 - "$out" <<EOF
import json, sys
json.dump({
  "git_commit": "$(git rev-parse HEAD)",
  "version": "$(cat mkosi.version)",
  "arch_snapshot": "$(arch_pin)",
  "shell_builder": {"base": "$(builder_base)", "snapshot": "$(builder_pin)"},
  "bun": "$(bun_version)",
  "desync": "$(desync_version)",
  "llama_server": "$(llama_build)",
  "silero_vad_url": "$(silero_url)",
  "mkosi": {"version": "$(mkosi_version)", "origin": "$(mkosi_origin)"},
  "mkosi_tools_tree": {
    "built": "$(tools_built)",
    "distribution": "$(tools_field distribution)",
    "release": "$(tools_field release)",
    "pinned_mirror": "$(grep -m1 '^ToolsTreeMirror=' mkosi.conf | cut -d= -f2-)",
    "cached_mirror": "$(tools_field mirror)",
    "manifest_sha256": "$manifest_sha",
  },
}, open(sys.argv[1], "w"), indent=2)
EOF
  echo "Wrote $out"
}

case "${1:-report}" in
  report)             shift || true; cmd_report "$@" ;;
  check)              cmd_check ;;
  refresh-tools-tree) cmd_refresh_tools_tree ;;
  record)             shift; cmd_record "$@" ;;
  *) echo "Usage: $0 {report [--upstream]|check|refresh-tools-tree|record <out.json>}" >&2; exit 2 ;;
esac
