#!/usr/bin/env bash
# Check the Git inputs plus new, non-ignored working files before sync/build.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
files=$(mktemp)
trap 'rm -f -- "$files"' EXIT
git ls-files -z --cached --others --exclude-standard -- \
  ':(icase)*.patch' ':(icase)*PKGBUILD' ':(icase)*recipe.sh' > "$files"
fail=0
reject() { printf 'FAIL: %s — %s\n' "$1" "$2" >&2; fail=1; }
layout='^(mkosi\.custom-packages|tools/custom-builds)/[^/]+/(PKGBUILD|recipe\.sh|patches/[0-9]{4}-[^/]+\.patch)$'
while IFS= read -r -d '' path; do
  # A tracked file may have moved locally before the coordinator stages it.
  [[ -e "$path" || -L "$path" ]] || continue
  case "${path,,}" in
    *.patch|pkgbuild|*/pkgbuild|*.pkgbuild|recipe.sh|*/recipe.sh)
      if [[ ! "$path" =~ $layout || -L "$path" ]]; then
        reject "$path" 'use the custom build layout in mkosi.custom-packages/README.md'
      fi ;;
  esac
done < "$files"

shopt -s nullglob
for dir in mkosi.custom-packages/*/ tools/custom-builds/*/; do
  [[ -f "${dir}README.md" ]] || reject "$dir" 'missing README.md'
  patches=("$dir"patches/*.patch)
  if [[ -d "${dir}patches" && ${#patches[@]} == 0 ]]; then
    reject "$dir" 'empty patches directory'
  fi
  if [[ ! -f "${dir}config-fragment" && ! -f "${dir}recipe.sh" && ! -f "${dir}PKGBUILD" ]]; then
    reject "$dir" 'missing recipe.sh, PKGBUILD or config-fragment'
  fi
done
if (( fail == 0 )); then echo 'OK: image and host custom build layouts verified.'; fi
exit "$fail"
