#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-files-live <instance> <uid> [migration|virtual|slice|menu-audit|menu-open|nav|mutate|clipboard|clipboard-same|archive|create|create-seeded|mutate-keys|rename-refuse|formats|bindings|viewmenu|closure|drawer]'
  echo '  migration: owned package/root/child/helper workflows and remount; restores both Files preferences exactly; no clipboard/native decisions.'
  echo '  virtual: run only the virtual archive phases (browse, read, private cache, HTTP range, Open With) instead of the whole suite.'
  echo '  slice: run only the permissions and preview dependency phases (owned fixtures, exact mode restore, cleanup).'
  echo '  nav: human navigation bindings (back, forward, up, breadcrumb, sidebar home, view, sort menu, tab strip) on an owned fixture tree; restores tab, folder, view and sort.'
  echo '  mutate: scoped Size/Reverse sort clicks plus Rename, Move to Trash and Restore of one uniquely named owned fixture through the exact handle of the real context menu; persists the full JSON artifact and prints its path and sha256.'
  echo '  clipboard: internal file-manager Cut, Copy and Paste (menu clicks, then Ctrl+C/Ctrl+V parity) on uniquely named owned fixtures; refuses a nonempty clipboard, restores the key, persists the sha256 artifact.'
  echo '  clipboard-same: same-folder menu Copy then Paste twice on an owned UUID file; expects (Copy) and (Copy 2) duplicates with equal digests, no native dialog.'
  echo '  drawer: Files embedded terminal drawer lifecycle in an OWNED Files window it launches (refuses an existing Files window); no shell input; persists the sha256 artifact.'
  echo '  archive: real context menu Compress to ZIP then Extract Here on an owned UUID fixture; completed compress/extract tasks, digest equality, persists the sha256 artifact.'
  echo '  create: empty-area context menu New Folder and New File through the exact handle and the inline editor on an owned empty folder; persists the sha256 artifact.'
  echo '  mutate-keys: F2 rename and Delete move-to-Trash by the real keyboard handler, then Restore from the Trash view menu, on one owned UUID fixture; persists the sha256 artifact.'
  echo '  rename-refuse: F2 rename to a refused name on an owned fixture; asserts unchanged bytes, no dialog, inline editor torn down and a second editor opens.'
  echo '  formats: structured files.archive.compress/extract for tar.gz and tar.xz on owned fixtures; exact task identity, completed results, independent digests; persists the sha256 artifact.'
  echo '  bindings: real toolbar/row bindings for Refresh, hidden toggle, preview toggle and right tabs, row selection and preview read; reversible, refuses a nonempty selection; persists the sha256 artifact.'
  echo '  viewmenu: rendered View menu Sidebar and Preview Panel, the wide-preview header button and Ctrl+R/Ctrl+H/Ctrl+P hotkeys; reversible, refuses a nonempty selection; persists the sha256 artifact.'
  echo '  closure: ONE combined gate for the remaining software bindings: View menu submenus, tab menu rows and Ctrl+T/W/A/F, Backspace, sidebar places, New Window, synthetic drop; reversible; persists the sha256 artifact.'
  echo '  menu-audit: read-only reachability audit of the context menu / Open With submenu on one owned fixture row; cancels the menu through its exact handle.'
  echo '  menu-open: click the first party Open and Open With > Text Editor entries of the context menu on one owned plain JSON fixture row; restores the editor and Files.'
  echo 'Requires an exclusive test reservation. Works only inside one temporary folder it creates and deletes; touches no other user file.'
  exit 2
fi
instance="$1"; uid="$2"; selector="${3:-}"
if [[ "$selector" == migration ]]; then
  just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
  just write --instance "$instance" /tmp/owned-app-fixture.mjs scripts/test/owned-app-fixture.mjs
  just write --instance "$instance" /tmp/appmage-files-package.mjs scripts/test/files-package-live.mjs
  artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
  artifact="$artifact_dir/files-package-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
  just run --instance "$instance" -- bun /tmp/appmage-files-package.mjs "$uid" | tee "$artifact"
  echo "artifact: $(pwd)/$artifact"
  sha256sum "$artifact"
  exit $?
fi
if [[ -n "$selector" && "$selector" != "virtual" && "$selector" != "slice" && "$selector" != "menu-audit" && "$selector" != "menu-open" && "$selector" != "nav" && "$selector" != "mutate" && "$selector" != "clipboard" && "$selector" != "clipboard-same" && "$selector" != "archive" && "$selector" != "create" && "$selector" != "create-seeded" && "$selector" != "mutate-keys" && "$selector" != "rename-refuse" && "$selector" != "formats" && "$selector" != "bindings" && "$selector" != "viewmenu" && "$selector" != "closure" && "$selector" != "drawer" ]]; then echo "Unknown phase selector: $selector" >&2; exit 2; fi
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/files-virtual-cache-lib.mjs scripts/test/files-virtual-cache-lib.mjs
if [[ "$selector" == "drawer" ]]; then
  # owns its own Files window (refuses an existing one); artifact is the exact stdout record, written once after the script's cleanup
  just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
  just write --instance "$instance" /tmp/appmage-files-drawer.mjs scripts/test/files-drawer-live.mjs
  artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
  artifact="$artifact_dir/files-drawer-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
  just run --instance "$instance" -- bun /tmp/appmage-files-drawer.mjs "$uid" | grep -E '^\{"passed"' | tail -1 > "$artifact" || true
  [[ -s "$artifact" ]] || { echo "no result record was emitted" >&2; exit 1; }
  cat "$artifact"; echo "artifact: $(pwd)/$artifact"; sha256sum "$artifact"
  grep -q '^{"passed":true' "$artifact"
  exit $?
fi
if [[ "$selector" == "menu-audit" || "$selector" == "menu-open" || "$selector" == "nav" || "$selector" == "mutate" || "$selector" == "clipboard" || "$selector" == "clipboard-same" || "$selector" == "archive" || "$selector" == "create" || "$selector" == "create-seeded" || "$selector" == "mutate-keys" || "$selector" == "rename-refuse" || "$selector" == "formats" || "$selector" == "bindings" || "$selector" == "viewmenu" || "$selector" == "closure" ]]; then
  just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
  just write --instance "$instance" /tmp/appmage-files-menu-audit.mjs scripts/test/files-menu-audit.mjs
  mode=read; [[ "$selector" == "menu-open" ]] && mode=open; [[ "$selector" == "nav" ]] && mode=nav; [[ "$selector" == "mutate" ]] && mode=mutate; [[ "$selector" == "clipboard" ]] && mode=clipboard; [[ "$selector" == "clipboard-same" ]] && mode=clipboard-same; [[ "$selector" == "archive" ]] && mode=archive; [[ "$selector" == "create" ]] && mode=create; [[ "$selector" == "create-seeded" ]] && mode=create-seeded; [[ "$selector" == "mutate-keys" ]] && mode=mutate-keys; [[ "$selector" == "rename-refuse" ]] && mode=rename-refuse; [[ "$selector" == "formats" ]] && mode=formats; [[ "$selector" == "bindings" ]] && mode=bindings; [[ "$selector" == "viewmenu" ]] && mode=viewmenu; [[ "$selector" == "closure" ]] && mode=closure
  if [[ "$mode" == "mutate" || "$mode" == "clipboard" || "$mode" == "clipboard-same" || "$mode" == "archive" || "$mode" == "create" || "$mode" == "create-seeded" || "$mode" == "mutate-keys" || "$mode" == "rename-refuse" || "$mode" == "formats" || "$mode" == "bindings" || "$mode" == "viewmenu" || "$mode" == "closure" ]]; then
    # the retained artifact is the exact stdout record of the run, written once after the script's own cleanup
    artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
    artifact="$artifact_dir/files-$mode-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
    status=0
    just run --instance "$instance" -- bun /tmp/appmage-files-menu-audit.mjs "$uid" "$mode" | grep -E '^\{"passed"' | tail -1 > "$artifact" || status=$?
    [[ -s "$artifact" ]] || { echo "no result record was emitted" >&2; exit 1; }
    cat "$artifact"; echo "artifact: $(pwd)/$artifact"; sha256sum "$artifact"
    grep -q '^{"passed":true' "$artifact"
    exit $?
  fi
  just run --instance "$instance" -- bun /tmp/appmage-files-menu-audit.mjs "$uid" "$mode"
  exit 0
fi
just write --instance "$instance" /tmp/appmage-files-live.mjs scripts/test/files-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-files-live.mjs "$uid" ${selector:+"$selector"}
