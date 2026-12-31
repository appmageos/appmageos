#!/usr/bin/env bash
set -euo pipefail

if [[ "$EUID" -ne 0 ]]; then
  echo 'Run just test-etc-materialization: its isolated pinned builder supplies required root ownership metadata.' >&2
  exit 2
fi

assert_no_initial_session() {
  local config="$1" result
  if grep -Fq '[initial_session]' "$config"; then
    echo 'unexpected automatic login in materialized greetd policy' >&2
    return 1
  else
    result=$?
    [[ "$result" -eq 1 ]] || return "$result"
  fi
}

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
test_root="$(mktemp -d /tmp/appmage-etc-test.XXXXXX)"
trap 'rm -rf "$test_root"' EXIT

initrd_setup="$repo_root/mkosi.initrd.include/mkosi.extra/usr/lib/appmage/appmage-initrd-etc-setup"
initrd_requires="$repo_root/mkosi.initrd.include/mkosi.extra/usr/lib/systemd/system/initrd-root-fs.target.requires/appmage-initrd-etc-setup.service"
dev_reset="$repo_root/mkosi.profiles/dev/mkosi.extra/usr/lib/appmage/appmage-dev-reset-to-live"
dev_root_partition="$repo_root/mkosi.profiles/dev/mkosi.repart/10-root.conf"
release_root_partition="$repo_root/mkosi.profiles/release/mkosi.repart/10-root.conf"
postinstall="$repo_root/mkosi.postinst"
grep -Fq '[[ -d "$sysroot/var" ]]' "$initrd_setup" || { echo "initrd does not validate the immutable /var mountpoint" >&2; exit 1; }
if grep -Ev '^[[:space:]]*#' "$initrd_setup" | grep -Eq 'udevadm[[:space:]]+settle'; then
  echo "initrd waits on the global udev queue instead of its required var device" >&2
  exit 1
fi
if grep -Ev '^[[:space:]]*#' "$initrd_setup" | grep -Eq '(^|[[:space:]])awk([[:space:]]|$)'; then
  echo "initrd setup depends on awk, which is absent from the minimal image" >&2
  exit 1
fi
if grep -Eq 'install -d[^[:cntrl:]]*"\$sysroot/(var|etc)"([[:space:]]|$)' "$initrd_setup"; then
  echo "initrd attempts to mutate a mountpoint on the read-only host root" >&2
  exit 1
fi
[[ -L "$initrd_requires" ]] || { echo "writable /etc setup is not a hard initrd dependency" >&2; exit 1; }
grep -Fq 'LIVE_ACCOUNT_POLICY=' "$dev_reset" || { echo "development reset leaves the live account locked" >&2; exit 1; }
grep -Fq 'AUTOLOGIN_STATE=' "$dev_reset" || { echo "development reset leaves stale autologin state" >&2; exit 1; }
grep -Fxq 'ExcludeFiles=/var/*' "$dev_root_partition" || { echo "development root image drops the /var mountpoint" >&2; exit 1; }
grep -Fxq 'ExcludeFiles=/var/*' "$release_root_partition" || { echo "release root image drops the /var mountpoint" >&2; exit 1; }
grep -Fq '/etc/systemd/user/graphical-session.target.wants/appmage-desktop-shell.service' "$postinstall" || {
  echo "assembled image does not enable the desktop shell user unit before factory capture" >&2
  exit 1
}

install -d "$test_root/etc/pam.d" "$test_root/etc/ssh" "$test_root/etc/greetd" "$test_root/etc/systemd/user/graphical-session.target.wants" "$test_root/usr/lib/appmage" "$test_root/var/lib/appmage"
install -m0644 "$repo_root/mkosi.extra/usr/lib/appmage/etc-preserve-patterns.json" "$test_root/usr/lib/appmage/etc-preserve-patterns.json"
printf 'root:x:0:0:root:/root:/bin/bash\n' > "$test_root/etc/passwd"
if "$repo_root/scripts/generate-etc-factory.py" "$test_root" 2>/dev/null; then
  echo "an image without the linker's cache was accepted" >&2
  exit 1
fi
printf 'cache\n' > "$test_root/etc/ld.so.cache"
printf 'machine-one\n' > "$test_root/etc/hostname"
printf 'auth required pam_v1.so\n' > "$test_root/etc/pam.d/appmage-remote"
printf 'host-key\n' > "$test_root/etc/ssh/ssh_host_ed25519_key"
printf '[initial_session]\ncommand = "live"\n\n[default_session]\ncommand = "greeter"\n' > "$test_root/etc/greetd/config.toml"
if assert_no_initial_session "$test_root/etc/greetd/config.toml" 2>/dev/null; then
  echo 'negative login-policy assertion accepted an initial_session' >&2
  exit 1
fi
if assert_no_initial_session "$test_root/etc/missing-test-policy" 2>/dev/null; then
  echo 'negative login-policy assertion accepted an unreadable file' >&2
  exit 1
fi

"$repo_root/scripts/generate-etc-factory.py" "$test_root"

# appmage-etc-sync is a compiled Rust binary (rewritten 2026-08-18 -- see
# subsystems/web-runtime/etc-sync -- to remove the boot-critical-path cost of
# a cold Python interpreter start). Build and exercise it in the pinned native
# builder as root: regenerated manifests normalize development UID/GID metadata
# to root, so an unprivileged host cannot apply the resulting ownership. Do not
# relax the materializer for that fixture. The Just recipe owns the container.
etc_sync_crate="$repo_root/subsystems/web-runtime/etc-sync"
(cd "$etc_sync_crate" && cargo build --release --locked --quiet)
install -m0755 "$etc_sync_crate/target/release/appmage-etc-sync" "$test_root/usr/lib/appmage/appmage-etc-sync"
if grep -Fq 'root.join("run/' "$etc_sync_crate/src/main.rs"; then
  echo "materializer lock depends on host /run before switch-root" >&2
  exit 1
fi

rm -rf "$test_root/etc"
install -d "$test_root/etc"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root" --seed

grep -Fx 'machine-one' "$test_root/etc/hostname" >/dev/null
grep -Fx 'root:x:0:0:root:/root:/bin/bash' "$test_root/etc/passwd" >/dev/null
grep -Fx 'auth required pam_v1.so' "$test_root/etc/pam.d/appmage-remote" >/dev/null
# systemd's ConditionNeedsUpdate=/etc is false: ldconfig and sysusers don't run at each start of a live drive.
test ! "$test_root/usr" -nt "$test_root/etc/.updated"

printf 'machine-custom\n' > "$test_root/etc/hostname"
printf 'root:changed:0:0:root:/root:/bin/bash\n' > "$test_root/etc/passwd"
printf 'auth required pam_v2.so\n' > "$test_root/usr/share/factory/etc/pam.d/appmage-remote"
printf 'obsolete\n' > "$test_root/usr/share/factory/etc/obsolete.conf"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root" --generate-manifest 2>/dev/null && {
  echo "manifest generation unexpectedly succeeded without a development marker" >&2
  exit 1
}
touch "$test_root/usr/lib/appmage/development-mode"
# Development-source ownership must normalize to root in the generated policy,
# not silently preserve the developer UID in the assembled system configuration.
chown 1000:1000 "$test_root/usr/share/factory/etc/pam.d/appmage-remote"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root" --generate-manifest
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root"

grep -Fx 'machine-custom' "$test_root/etc/hostname" >/dev/null
grep -Fx 'root:changed:0:0:root:/root:/bin/bash' "$test_root/etc/passwd" >/dev/null
grep -Fx 'auth required pam_v2.so' "$test_root/etc/pam.d/appmage-remote" >/dev/null
test "$(stat -c '%u:%g' "$test_root/etc/pam.d/appmage-remote")" = '0:0'
test -f "$test_root/etc/obsolete.conf"

rm "$test_root/usr/share/factory/etc/obsolete.conf"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root" --generate-manifest
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root"
test ! -e "$test_root/etc/obsolete.conf"

install -d "$test_root/var/lib/appmage/provisioning"
printf '{}\n' > "$test_root/var/lib/appmage/provisioning/installed.json"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root"
assert_no_initial_session "$test_root/etc/greetd/config.toml"
test "$(stat -c '%u:%g:%a' "$test_root/etc/greetd/config.toml")" = '0:0:644'
test "$(readlink "$test_root/etc/systemd/user/graphical-session.target.wants/appmage-desktop-shell.service")" = "/usr/lib/systemd/user/appmage-desktop-shell.service"

install -d "$test_root/var/lib/appmage/config"
printf '{"schemaVersion":1,"enabled":true,"username":"developer"}\n' > "$test_root/var/lib/appmage/config/autologin.json"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root"
grep -Fx 'user = "developer"' "$test_root/etc/greetd/config.toml" >/dev/null
printf '{"schemaVersion":1,"enabled":false}\n' > "$test_root/var/lib/appmage/config/autologin.json"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root"
assert_no_initial_session "$test_root/etc/greetd/config.toml"

install -d "$test_root/usr/share/factory/etc/escape"
printf 'must-not-escape\n' > "$test_root/usr/share/factory/etc/escape/policy.conf"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root" --generate-manifest
rm -rf "$test_root/etc/escape"
ln -s "$test_root/var" "$test_root/etc/escape"
"$test_root/usr/lib/appmage/appmage-etc-sync" --root "$test_root"
test ! -e "$test_root/var/policy.conf"
grep -Fx 'must-not-escape' "$test_root/etc/escape/policy.conf" >/dev/null

echo "Writable /etc materialization tests passed."
