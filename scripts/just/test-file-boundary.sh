#!/usr/bin/env bash
# `just test-file-boundary`: file calls work only on the places they were allowed to use, with the real tools that confine
# programs. A missing tool is a failure here, never a skip (APPMAGE_RELEASE_CHECKS=1). A machine that has setpriv with
# Landlock (util-linux 2.41), a bwrap that takes open folders, rg, fd and bun runs the tests itself. Any other one runs them
# in the pinned builder image, which gets rg and fd from its own package snapshot and the Bun that the OS image ships.
#
#   scripts/just/test-file-boundary.sh [--container]    --container: in the builder image, whatever this machine has
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
web="$root/subsystems/web-runtime/apps"

run_tests() {
  export APPMAGE_RELEASE_CHECKS=1
  (cd "$web/system-ui-server" && bun test --isolate --timeout 60000 tests/files-approved-places.test.js tests/files-swapped-folders.test.js tests/thumbnails.test.js \
    tests/search-protected-places.test.js tests/files-handed-on.test.js tests/router-approved-places.test.js)
  (cd "$web/files" && bun test --isolate --timeout 60000 tests/files-search.test.js)
}

# Programs may only be started from /usr when they are confined, so rg and fd must be there. bwrap must also really start.
can_confine() {
  local tool
  for tool in bun setpriv bwrap rg fd; do command -v "$tool" >/dev/null || return 1; done
  [[ "$(readlink -f "$(command -v rg)")" == /usr/* && "$(readlink -f "$(command -v fd)")" == /usr/* ]] || return 1
  setpriv --help 2>&1 | grep -q -- --landlock-access || return 1
  bwrap --help 2>&1 | grep -q -- --ro-bind-fd || return 1
  bwrap --unshare-all --ro-bind / / true 2>/dev/null
}

case "${1:-}" in
  --inside) run_tests; exit ;;
  --container) ;;
  "") if can_confine; then run_tests; exit; fi ;;
  *) echo "usage: test-file-boundary.sh [--container]" >&2; exit 2 ;;
esac

engine=()
if command -v docker >/dev/null; then
  bash "$root/scripts/ensure-shell-builder.sh"
  engine=(docker run --security-opt seccomp=unconfined --security-opt apparmor=unconfined) # bwrap makes namespaces of its own
elif command -v podman >/dev/null; then
  source "$root/scripts/lib/container-recipe.sh"
  want="$(container_recipe_sha256 "$root/subsystems/web-runtime/shell/Dockerfile.build")"
  have="$(podman image inspect appmage-shell-builder --format '{{index .Config.Labels "org.appmage.builder.source-sha256"}}' 2>/dev/null || true)"
  [[ "$have" == "$want" ]] || { echo "test-file-boundary: the builder image here is missing or not this checkout's (scripts/ensure-shell-builder.sh makes it)" >&2; exit 1; }
  engine=(podman run --userns=keep-id)
else
  echo "test-file-boundary: this machine cannot confine programs, and it has neither docker nor podman" >&2; exit 1
fi

variant=avx2; grep -qw avx2 /proc/cpuinfo || variant=baseline
bun="$root/.runtime/cache/test-file-boundary/bun-$variant"
bash "$root/scripts/fetch-bun.sh" "$bun" "$variant"

# A worktree's node_modules, or single packages in it, can be links into another checkout: the node_modules folders they
# point into are needed too, at their own places.
mounts=(-v "$root:$root:ro" -v "$(readlink -f "$bun"):/usr/local/bin/bun:ro")
while read -r folder; do
  [[ "$folder" == "$root"/* ]] || mounts+=(-v "$folder:$folder:ro")
done < <({
  find "$root/subsystems/web-runtime" -name node_modules -prune -type l -exec readlink -f {} +
  find "$root/subsystems/web-runtime" -name node_modules -prune -type d -print0 |
    xargs -0 -I{} find {} -mindepth 1 -maxdepth 2 -type l ! -path '*/.bin/*' -printf '%p\0' | xargs -0r readlink -f |
    sed -n 's|^\(.*/node_modules\)/.*|\1|p'
} | sort -u)

"${engine[@]}" --rm --user 0 "${mounts[@]}" -e TEST_UID="$(id -u)" -e TEST_GID="$(id -g)" -e SCRIPT="$root/scripts/just/test-file-boundary.sh" \
  appmage-shell-builder bash -euc '
    pacman -S --noconfirm --needed ripgrep fd >/dev/null
    [[ "$TEST_UID" != 0 ]] || { echo "test-file-boundary: run it as an ordinary user" >&2; exit 1; }
    getent passwd "$TEST_UID" >/dev/null || useradd --no-create-home --uid "$TEST_UID" tester
    install -d -o "$TEST_UID" -g "$TEST_GID" /tmp/home
    HOME=/tmp/home exec setpriv --reuid "$TEST_UID" --regid "$TEST_GID" --clear-groups bash "$SCRIPT" --inside'
