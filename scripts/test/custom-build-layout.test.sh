#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
git init -q
mkdir -p scripts mkosi.custom-packages/example/patches tools/custom-builds/tool/patches
cp "$root/scripts/check-custom-packages.sh" scripts/
for dir in mkosi.custom-packages/example tools/custom-builds/tool; do
  touch "$dir"/{README.md,recipe.sh,patches/0001-example.patch}
done
touch mkosi.custom-packages/example/PKGBUILD
echo .runtime/ > .gitignore
mkdir .runtime
touch .runtime/PKGBUILD
check() { bash scripts/check-custom-packages.sh; }
check
reject() {
  if check >log 2>&1; then echo "Unexpectedly accepted $1" >&2; exit 1; fi
  grep -Fq "$1" log
}
for path in 'scripts/bad name.patch' PKGBUILD scripts/librice.PKGBUILD scripts/recipe.sh tools/custom-builds/tool/patches/bad.patch mkosi.custom-packages/example/loose.patch; do
  touch "$path"
  reject "$path"
  rm "$path"
done
touch tracked.patch
git add tracked.patch
reject tracked.patch
rm tracked.patch
check
rm tools/custom-builds/tool/README.md
reject tools/custom-builds/tool
for script in build-os sync-all; do
  grep -q '/check-custom-packages.sh' "$root/scripts/$script.sh"
done
touch tools/custom-builds/tool/README.md loose.patch
cp "$root/scripts/"{build-os,sync-all}.sh scripts/
for command in 'build-os.sh dev' 'sync-all.sh --instance fixture' 'sync-all.sh --app fixture'; do
  if bash scripts/$command >log 2>&1; then exit 1; fi
  grep -Fq 'FAIL: loose.patch' log
done
