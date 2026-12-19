#!/usr/bin/env bash
set -euo pipefail

# Single, maintainable way to move this repo's Arch Linux Archive
# snapshot pin forward -- see TASK-157. Keeps the OS image's own package
# set (mkosi.pacman/etc/pacman.d/mirrorlist) and the shell builder
# container (subsystems/web-runtime/shell/Dockerfile.build) pinned to the
# SAME date, since two independently-hand-edited dates is exactly the
# kind of drift this pin exists to prevent. check-build-provenance.sh
# asserts both files, and that they match.

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly DATE="${1:-}"
readonly REASON="${2:-}"

if [[ ! "$DATE" =~ ^[0-9]{4}/[0-9]{2}/[0-9]{2}$ ]] || [[ -z "$REASON" ]]; then
  echo "Usage: $0 <YYYY/MM/DD> \"<reason for this specific date>\"" >&2
  echo "  Example: $0 2026/09/01 \"kernel binder regression fixed upstream, confirmed on this snapshot\"" >&2
  exit 2
fi

echo "==> Verifying the snapshot actually exists at archive.archlinux.org..."
snapshot_url="https://archive.archlinux.org/repos/$DATE/core/os/x86_64/"
if ! curl -sfI "$snapshot_url" >/dev/null; then
  echo "No snapshot found at $snapshot_url -- Arch Linux Archive snapshots aren't taken every single day. Check https://archive.archlinux.org/repos/ for real available dates near $DATE." >&2
  exit 1
fi
echo "    Confirmed: $snapshot_url exists."

mirrorlist="$ROOT_DIR/mkosi.pacman/etc/pacman.d/mirrorlist"
dockerfile="$ROOT_DIR/subsystems/web-runtime/shell/Dockerfile.build"

sed -i -E "s#archive\.archlinux\.org/repos/[0-9]{4}/[0-9]{2}/[0-9]{2}#archive.archlinux.org/repos/$DATE#" "$mirrorlist"
sed -i -E "s#archive\.archlinux\.org/repos/[0-9]{4}/[0-9]{2}/[0-9]{2}#archive.archlinux.org/repos/$DATE#" "$dockerfile"
# The mkosi tools tree (ToolsTreeMirror=) carries the keyring that verifies the
# image's packages, so it moves with the image pin.
sed -i -E "s#^(ToolsTreeMirror=https://archive\.archlinux\.org/repos/)[0-9]{4}/[0-9]{2}/[0-9]{2}#\1$DATE#" "$ROOT_DIR/mkosi.conf"
# Declared subsystem extensions install from the same snapshot.
for sub in "$ROOT_DIR"/subsystems/*/mkosi.conf; do
  [[ -f "$(dirname "$sub")/payload.json" ]] || continue
  sed -i -E "s#^((Mirror|ToolsTreeMirror)=https://archive\.archlinux\.org/repos/)[0-9]{4}/[0-9]{2}/[0-9]{2}#\1$DATE#" "$sub"
done

echo "==> Updated both pins to $DATE:"
grep -F "archive.archlinux.org/repos/$DATE" "$mirrorlist" "$dockerfile" "$ROOT_DIR/mkosi.conf"

today="$(date +%Y-%m-%d)"
changelog="$ROOT_DIR/CHANGELOG.md"
if grep -q '^## \[Unreleased\]' "$changelog" 2>/dev/null; then
  entry="- Arch Linux Archive snapshot pin moved to $DATE ($today): $REASON"
  # Insert right after the first "### Changed" under [Unreleased], creating
  # that subsection if it doesn't exist yet -- matches this file's existing
  # Keep a Changelog-style structure rather than inventing a new one.
  if awk '/^## \[Unreleased\]/{f=1} f && /^### Changed/{found=1} /^## \[/{if(!/Unreleased/)f=0} END{exit !found}' "$changelog"; then
    awk -v entry="$entry" '
      /^### Changed/ && !done { print; print entry; done=1; next }
      { print }
    ' "$changelog" > "$changelog.tmp" && mv "$changelog.tmp" "$changelog"
  else
    awk -v entry="$entry" '
      /^## \[Unreleased\]/ && !done { print; print ""; print "### Changed"; print entry; done=1; next }
      { print }
    ' "$changelog" > "$changelog.tmp" && mv "$changelog.tmp" "$changelog"
  fi
  echo "==> Recorded in CHANGELOG.md under [Unreleased] > Changed."
else
  echo "==> WARNING: could not find '## [Unreleased]' in CHANGELOG.md -- add the pin-bump entry manually:" >&2
  echo "    $entry" >&2
fi

history_doc="$ROOT_DIR/project/docs/architecture/specs/release-build-provenance-and-development-isolation.md"
if [[ -f "$history_doc" ]] && grep -q '^### Pin history' "$history_doc"; then
  row="| $DATE | $today | $REASON |"
  awk -v row="$row" '
    /^\| Date pinned \| Bumped on \| Reason \|/ { print; getline; print; print row; next }
    { print }
  ' "$history_doc" > "$history_doc.tmp" && mv "$history_doc.tmp" "$history_doc"
  echo "==> Recorded in project/docs/architecture/specs/release-build-provenance-and-development-isolation.md's Pin history table."
else
  echo "==> WARNING: could not find the '### Pin history' table in $history_doc -- add this row manually:" >&2
  echo "    | $DATE | $today | $REASON |" >&2
fi

echo "==> The cached mkosi tools tree predates this snapshot; its Arch keyring may be too old"
echo "    to verify it. Run: just build-inputs refresh-tools-tree   (builds check this too)."
echo "==> Next: rebuild and test BEFORE committing -- 'just build-os dev' at minimum, ideally the same"
echo "    real-hardware/VM verification that caught the last regression this pin exists to prevent."
