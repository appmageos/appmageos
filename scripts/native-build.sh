#!/usr/bin/env bash
# The native programs of a full `just sync`, built on another machine from one commit.
#
#   just native-build --on <instance> [--commit <rev>] [--cpus 2] [--dir <folder on it>]
#   just sync --instance <name> --prebuilt <folder that printed>
#
# For a development host that is busy, hot or short of disk. The builder must have the same pinned builder image
# (podman, image appmage-shell-builder; its label names the Dockerfile it was made from). Only NATIVE_SOURCES are sent,
# so a source missing from that list fails the build here instead of going unnoticed. The result is a folder with the programs
# and `manifest`: the commit, the builder and a SHA-256 for each program. `--install` (run by sync) puts them where
# a local build does, after it has checked that every hash is right, that the builder is this checkout's and that this
# checkout's native sources are exactly that commit's, uncommitted changes included.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

NATIVE_SOURCES=(
  subsystems/web-runtime/{shell,wakeword-server,pty-helper,session-agent,file-index,etc-sync,pam-auth-helper,appmage-streamd,spice-viewer,remote-input,remote-capture}
  subsystems/web-runtime/remote-sessiond/pam_session.c
  subsystems/platform-capabilities subsystems/mesh/meshd subsystems/mesh/relay-proto subsystems/wayfire-remote
  subsystems/web-runtime/apps/system-ui-server/src/client/components/app-shell/OsAppShellBase.js
  subsystems/web-runtime/apps/browser/src/client/BrowserPageFavicon.js
  subsystems/web-runtime/apps/system-ui-server/src/server/permissions/SitePermissions.js
  tests/remote-capture scripts/build-remote-input.sh scripts/build-remote-capture-poc.sh scripts/build-spice-viewer.sh scripts/native-build.sh scripts/lib/container-recipe.sh
  scripts/fetch-sherpa-onnx.sh mkosi.extra/usr/share/licenses/appmage-speech/provenance.json
)
NATIVE_PROGRAMS=(
  subsystems/web-runtime/shell/target/release/shell
  subsystems/web-runtime/wakeword-server/target/release/appmage-wakeword-server
  subsystems/web-runtime/pty-helper/target/release/appmage-pty-helper
  subsystems/web-runtime/session-agent/target/release/appmage-session-agent
  subsystems/web-runtime/file-index/target/release/appmage-file-index
  subsystems/web-runtime/etc-sync/target/release/appmage-etc-sync
  subsystems/web-runtime/pam-auth-helper/target/release/appmage-pam-auth
  subsystems/web-runtime/appmage-streamd/target/release/appmage-streamd
  subsystems/platform-capabilities/target/release/appmage-platform-capabilities
  subsystems/mesh/target/release/appmage-meshd
  subsystems/web-runtime/spice-viewer/bin/appmage-spice-viewer
  .runtime/build/appmage-remote-pam-session
  .runtime/build/appmage-remote-inputd
  .runtime/build/remote-capture-poc/{libgstappmagepipewire,libappmage-remote,libappmage-capture,libappmage-a11y}.so
)
die() { echo "native-build: $*" >&2; exit 1; }
source "$(dirname "${BASH_SOURCE[0]}")/lib/container-recipe.sh"
builder_of() { container_recipe_sha256 "$1/subsystems/web-runtime/shell/Dockerfile.build"; }

# Inside the builder image, in the folder with the sources.
compile() {
  local crate features
  bash scripts/fetch-sherpa-onnx.sh
  for crate in shell wakeword-server pty-helper session-agent file-index etc-sync pam-auth-helper appmage-streamd; do
    features=(); [[ "$crate" == shell ]] && features=(--features dev-dialog-automation) # a development instance only, as in sync-all.sh
    echo "==> $crate"
    (cd "subsystems/web-runtime/$crate" && cargo build --release --locked "${features[@]}")
  done
  echo "==> platform capabilities and meshd"
  (cd subsystems/platform-capabilities && cargo build --release --locked)
  (cd subsystems/mesh/meshd && cargo build --release --locked --target-dir "$PWD/../target")
  echo "==> C programs"
  mkdir -p .runtime/build
  cc -O2 -Wall -Wextra -Werror subsystems/web-runtime/remote-sessiond/pam_session.c -o .runtime/build/appmage-remote-pam-session -lpam
  bash scripts/build-remote-input.sh .runtime/build/appmage-remote-inputd
  bash scripts/build-remote-capture-poc.sh
  APPMAGE_IN_BUILDER=1 bash scripts/build-spice-viewer.sh
  sha256sum "${NATIVE_PROGRAMS[@]}" > programs.sha256
}

install_from() {
  local from="$1" commit builder program
  [[ -f "$from/manifest" ]] || die "$from has no manifest"
  commit="$(sed -n 's/^commit //p' "$from/manifest")"; builder="$(sed -n 's/^builder //p' "$from/manifest")"
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] && git -C "$root" cat-file -e "$commit^{commit}" 2>/dev/null || die "the programs were built from a commit this checkout does not know"
  [[ "$builder" == "$(builder_of "$root")" ]] || die "the programs were built with another builder image than this checkout's"
  git -C "$root" diff --quiet "$commit" -- "${NATIVE_SOURCES[@]}" || die "the native sources here are not those of ${commit:0:9}; build again"
  [[ -z "$(git -C "$root" ls-files -o --exclude-standard -- "${NATIVE_SOURCES[@]}")" ]] || die "a native source here is in no commit; build again"
  [[ "$(sed -n 's/^[0-9a-f]\{64\}  //p' "$from/manifest" | sort)" == "$(printf '%s\n' "${NATIVE_PROGRAMS[@]}" | sort)" ]] || die "the manifest does not list exactly the programs of a sync"
  (cd "$from" && grep -E '^[0-9a-f]{64}  ' manifest | sha256sum --quiet --strict -c -) || die "a program is not the one that was built"
  source "$root/scripts/lib/cargo-target.sh"
  cargo_target_link_all "$root"
  for program in "${NATIVE_PROGRAMS[@]}"; do
    mkdir -p "$(dirname "$root/$program")"
    install -m 0755 "$from/$program" "$root/$program.new" && mv -f "$root/$program.new" "$root/$program"
  done
  echo "native-build: ${#NATIVE_PROGRAMS[@]} programs of ${commit:0:9} are in place"
}

case "${1:-}" in
  --compile) compile; exit ;;
  --install) install_from "${2:?--install <folder>}"; exit ;;
esac

on=""; rev=HEAD; cpus=2; dir=/var/lib/appmage-images/tests/native
while [[ $# -gt 0 ]]; do case "$1" in
  --on) on="$2"; shift 2 ;; --commit) rev="$2"; shift 2 ;; --cpus) cpus="$2"; shift 2 ;; --dir) dir="$2"; shift 2 ;;
  *) sed -n '2,5p' "${BASH_SOURCE[0]}" | sed 's/^# \?//' >&2; exit 2 ;;
esac; done
[[ -n "$on" ]] || die "--on <instance> is required"
[[ "$cpus" =~ ^[0-9]+$ && "$dir" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "invalid --cpus or --dir"
commit="$(git -C "$root" rev-parse --verify "$rev^{commit}")"
name="$(basename "$root")"; work="$dir/$name"; [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid checkout name"
builder="$(git -C "$root" show "$commit:subsystems/web-runtime/shell/Dockerfile.build" | container_recipe_sha256)"
stage="$(mktemp -d)"; trap 'rm -rf -- "$stage"' EXIT
git -C "$root" archive --format=tar.gz -o "$stage/sources.tgz" "$commit" -- "${NATIVE_SOURCES[@]}"
cat > "$stage/build.sh" <<REMOTE
set -euo pipefail
cd '$work'
exec 9>lock; flock -n 9 || { echo 'another build of this checkout is running' >&2; exit 1; }
[ "\$(podman image inspect appmage-shell-builder --format '{{index .Config.Labels "org.appmage.builder.source-sha256"}}')" = '$builder' ] || { echo 'the builder image here is not the one of this commit' >&2; exit 1; }
[ "\$(df --output=avail -BG . | tail -1 | tr -dc 0-9)" -ge 8 ] || { echo 'less than 8 GB free' >&2; exit 1; }
rm -rf new; mkdir -p new src cargo-home; tar -xzf sources.tgz -C new
# Unchanged files keep their time, so cargo builds only what changed.
rsync -rlpc --delete --exclude target --exclude .runtime --exclude /subsystems/web-runtime/spice-viewer/bin new/ src/; rm -rf new
podman run --rm --cpus $cpus --userns=keep-id -e CARGO_HOME=/cargo-home -e CARGO_BUILD_JOBS=$cpus -v '$work/cargo-home:/cargo-home' -v '$work/src:/workspace' -w /workspace appmage-shell-builder bash scripts/native-build.sh --compile
rm -rf out; mkdir out
(echo 'commit $commit'; echo 'builder $builder'; cat src/programs.sha256) > out/manifest
cut -c67- src/programs.sha256 | while read -r program; do install -D -m 0755 "src/\$program" "out/\$program"; done
REMOTE
just="just --justfile $root/Justfile"
$just run --instance "$on" -- "mkdir -p '$work'"
$just write --instance "$on" "$work/sources.tgz" "$stage/sources.tgz"
$just write --instance "$on" "$work/build.sh" "$stage/build.sh"
$just run --instance "$on" -- "bash '$work/build.sh'"
into="$root/.runtime/native/$name"; mkdir -p "$into"
$just pull --instance "$on" "$work/out" "$into"
echo "native-build: built from ${commit:0:9}. Now: just sync --instance <name> --prebuilt $into/out"
