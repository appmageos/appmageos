#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
profile="${1:?usage: check-build-provenance.sh <dev|release> [staged-tree]}"
staged_tree="${2:-}"
[[ "$profile" == dev || "$profile" == release ]] || { echo "invalid profile: $profile" >&2; exit 2; }

fail() {
  echo "build provenance check failed: $*" >&2
  exit 1
}

grep -Fq 'git ls-files -z mkosi.extra' "$repo_root/scripts/build-os.sh" || fail "common image tree is not index-declared"
grep -Fq 'scripts/fetch-bun.sh "$BUILD_TREE/usr/lib/appmage/runtime/bun-avx2" avx2' "$repo_root/scripts/build-os.sh" || fail "Bun AVX2 build is not fetched"
grep -Fq 'scripts/fetch-bun.sh "$BUILD_TREE/usr/lib/appmage/runtime/bun-baseline" baseline' "$repo_root/scripts/build-os.sh" || fail "Bun baseline (non-AVX2) build is not fetched"
grep -Fq 'git ls-files -z | rsync' "$repo_root/scripts/build-os.sh" || fail "release compilation source is not exported from the Git index"
grep -Fq 'Release builds require a clean tracked worktree.' "$repo_root/scripts/build-os.sh" || fail "release dirty-tree gate is missing"
if grep -Eq '(^|[[:space:]])APPMAGE_PORTAL_URL=' "$repo_root/scripts/build-os.sh"; then
  fail "ambient APPMAGE_PORTAL_URL changes image content"
fi
grep -Fq -- '--frozen-lockfile --production' "$repo_root/scripts/build-os.sh" || fail "production dependencies are not lockfile-frozen"
grep -Fq 'PINNED_SHA256=' "$repo_root/scripts/fetch-bun.sh" || fail "Bun is not repository-pinned"
grep -Eq '^FROM docker\.io/library/archlinux@sha256:[0-9a-f]{64}$' "$repo_root/subsystems/web-runtime/shell/Dockerfile.build" || fail "builder base image is not digest-pinned"
grep -Fq 'pacman -Syu --noconfirm' "$repo_root/subsystems/web-runtime/shell/Dockerfile.build" || fail "builder snapshot is only partially upgraded"
# Both the shell builder and the OS image's own package set must be
# pinned to an Arch Linux Archive snapshot (see TASK-157). The builder and
# mkosi's tools tree share one date. The image may be newer (programs built
# against older libraries run with newer ones of the same soname), never
# older. scripts/bump-archlinux-pin.sh moves all of them together.
builder_date="$(grep -oE 'archive\.archlinux\.org/repos/[0-9]{4}/[0-9]{2}/[0-9]{2}' "$repo_root/subsystems/web-runtime/shell/Dockerfile.build" | head -1)" || true
mirror_date="$(grep -oE '^Mirror=https://archive\.archlinux\.org/repos/[0-9]{4}/[0-9]{2}/[0-9]{2}' "$repo_root/mkosi.conf" | grep -oE 'archive\.archlinux\.org/repos/[0-9/]+' | head -1)" || true
[[ -n "$builder_date" ]] || fail "builder packages do not use an immutable repository snapshot"
[[ -n "$mirror_date" ]] || fail "OS image package set is not pinned to an Arch Linux Archive snapshot"
[[ ! "$mirror_date" < "$builder_date" ]] || fail "the OS image's Arch snapshot $mirror_date is older than the builder's $builder_date -- use scripts/bump-archlinux-pin.sh"
"$repo_root/scripts/check-image-packages.py" config "$profile" || fail "mkosi does not take the image's packages from the snapshot in mkosi.conf, or doesn't check their signatures"
tools_date="$(grep -oE '^ToolsTreeMirror=https://archive\.archlinux\.org/repos/[0-9]{4}/[0-9]{2}/[0-9]{2}' "$repo_root/mkosi.conf" | grep -oE 'archive\.archlinux\.org/repos/[0-9/]+' | head -1)" || true
[[ "$tools_date" == "$builder_date" ]] || fail "mkosi tools tree is not pinned to the shell builder's Arch snapshot ($tools_date vs $builder_date; ToolsTreeMirror= in mkosi.conf)"
for descriptor in "$repo_root"/subsystems/*/payload.json; do
  [[ -f "$descriptor" ]] || continue
  sub="$(basename "$(dirname "$descriptor")")"
  sub_conf="$repo_root/subsystems/$sub/mkosi.conf"
  for key in Mirror ToolsTreeMirror; do
    sub_date="$(grep -oE "^$key=https://archive\.archlinux\.org/repos/[0-9]{4}/[0-9]{2}/[0-9]{2}" "$sub_conf" | grep -oE 'archive\.archlinux\.org/repos/[0-9/]+' | head -1)" || true
    [[ "$sub_date" == "$mirror_date" ]] || fail "$sub subsystem $key= is not the image's Arch snapshot (${sub_date:-unpinned} vs $mirror_date); use scripts/bump-archlinux-pin.sh"
  done
done
grep -Fq 'scripts/ensure-shell-builder.sh' "$repo_root/scripts/build-os.sh" || fail "release build does not validate builder provenance"
grep -Fq 'scripts/generate-build-manifest.py' "$repo_root/scripts/build-os.sh" || fail "staged-root manifest generation is missing"
[[ ! -e "$repo_root/mkosi.extra/etc/skel/.config/pulse/cookie" ]] || fail "shared PulseAudio cookie in account skeleton"
[[ ! -e "$repo_root/mkosi.extra/etc/skel/.config/appmage/keyring/default.key" ]] || fail "shared keyring key in account skeleton"
[[ ! -e "$repo_root/mkosi.extra/etc/skel/.config/appmage/keyring/settings.json" ]] || fail "keyring settings in account skeleton (it named one account's keyring for every account; KeyringService creates its own)"

for config in "$repo_root/mkosi.profiles/dev/mkosi.conf" "$repo_root/mkosi.profiles/release/mkosi.conf"; do
  grep -Fq '../../mkosi.extra' "$config" && fail "profile directly imports live mkosi.extra: $config"
done

ignored_direct="$(git -C "$repo_root" ls-files --others --ignored --exclude-standard -- mkosi.initrd.include mkosi.profiles/dev/mkosi.extra mkosi.profiles/release/mkosi.extra)"
[[ -z "$ignored_direct" ]] || fail "ignored files under direct mkosi inputs: $ignored_direct"

node --import "$repo_root/subsystems/web-runtime/apps/system-ui-server/tests/test-env.js" \
  --test "$repo_root/subsystems/web-runtime/apps/system-ui-server/tests/no-raw-console-in-prod.test.js" >/dev/null 2>&1 \
  || fail "production codebase contains unmigrated console.* statements; use this.log or Logger"

if [[ -n "$staged_tree" ]]; then
  [[ -d "$staged_tree" ]] || fail "missing staged tree: $staged_tree"
  forbidden="$({
    find "$staged_tree" -xdev -path '*/node_modules/*' -prune -o \( \
      -path '*/.mozilla/*' -o -path '*/.config/mozilla/*' -o \
      -name 'Cookies' -o -name 'cookies.sqlite' -o -name 'places.sqlite' -o \
      -name '*.pyc' -o -name '*.pyo' -o -name '__pycache__' -o \
      -name '*.pem' -o -name '*.key' -o -name 'keyring.db' \
    \) -print
  } || true)"
  # One allowed .pem: the disk-unlock PUBLIC key the image ships (TASK-910 §5.3,
  # spec §14). Allowed only at that exact path and only if it holds a public key
  # and nothing private.
  # The update trust keys (trusted-keys/*.pem, release-engineering spec) are
  # allowed the same way: public key only, only directly in that folder.
  for pub in "$staged_tree/usr/lib/appmage/tpm2-pcr-unlock-public-key.pem" \
             "$staged_tree"/usr/lib/appmage/update/development-keys/dev.pem \
             "$staged_tree"/usr/lib/appmage/update/trusted-keys/*.pem; do
    if [[ -f "$pub" ]] && grep -q -- '-----BEGIN PUBLIC KEY-----' "$pub" && ! grep -q 'PRIVATE' "$pub"; then
      forbidden="$(grep -vxF -- "$pub" <<<"$forbidden" || true)"
    fi
  done
  [[ -z "$forbidden" ]] || fail "forbidden workstation state in staged tree: $forbidden"

  jq -e --arg version "$(tr -d '[:space:]' < "$repo_root/mkosi.version")" \
    '.releaseSequence > 0 and .version == $version and (.builtAt | length > 0) and .channel == "stable"' \
    "$staged_tree/usr/lib/appmage/release.json" >/dev/null 2>&1 || fail "the image does not carry its release sequence (release.json)"

  if [[ "$profile" == release ]]; then
    [[ ! -e "$staged_tree/usr/lib/appmage/update/development-keys" ]] || fail "development extension key in release tree"
    [[ ! -e "$staged_tree/usr/lib/appmage/development-mode" ]] || fail "development marker in release tree"
    [[ ! -e "$staged_tree/root/.ssh/authorized_keys" ]] || fail "development SSH key in release tree"
    ! grep -RqsE '10\.0\.2\.2:4035|os-dev\.appmage\.online' "$staged_tree/etc" "$staged_tree/usr/lib/systemd" 2>/dev/null || fail "development portal endpoint in release tree"
    ! grep -qs 'appmage/native-dialogs' "$staged_tree/usr/bin/shell" || fail "the release shell can answer the administrator's password dialog (dev-dialog-automation)"
    # A release machine must not ship an SSH server listening with password
    # login (the 0.2.0 candidate did, via a shared hardware preset).
    ! grep -RqsE '^\s*enable\s+sshd\.(service|socket)' "$staged_tree/etc/systemd/system-preset" "$staged_tree/usr/lib/systemd/system-preset" 2>/dev/null || fail "sshd enabled by preset in release tree"
    ! grep -RqsiE '^\s*(PermitRootLogin\s+yes|PasswordAuthentication\s+yes)' "$staged_tree/etc/ssh" "$staged_tree/usr/share/factory/etc/ssh" 2>/dev/null || fail "permissive SSH login config in release tree"
  fi
fi

echo "Build provenance checks passed for $profile."
