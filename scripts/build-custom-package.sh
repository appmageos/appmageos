#!/usr/bin/env bash
set -euo pipefail

# Builds a locally-overridden Arch package per the convention documented in
# mkosi.custom-packages/README.md -- a single, reusable path for "take
# Arch's package, apply one targeted config-fragment/patch change, ship
# that instead" rather than a bespoke one-off script per issue. See that
# README for the full layout and when this mechanism is (and isn't) the
# right tool.

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly NAME="${1:-}"
readonly OVERRIDE_DIR="$ROOT_DIR/mkosi.custom-packages/$NAME"
readonly BUILD_DIR="$ROOT_DIR/.runtime/custom-package-build/$NAME"
readonly REPO_DIR="$ROOT_DIR/.runtime/custom-packages"
readonly BUILDER_IMAGE="appmage-shell-builder"  # pinned, scripts/ensure-shell-builder.sh

if [[ -z "$NAME" || ! -d "$OVERRIDE_DIR" ]]; then
  echo "Usage: $0 <package-name>" >&2
  echo "  (expects mkosi.custom-packages/<package-name>/ to exist -- see mkosi.custom-packages/README.md)" >&2
  exit 2
fi

[[ -f "$OVERRIDE_DIR/README.md" ]] || { echo "Missing $OVERRIDE_DIR/README.md -- every override needs its rationale and tracking task documented." >&2; exit 2; }

# A package that is not in Arch at all (e.g. an AUR package) keeps its own
# pinned PKGBUILD here. It is built as-is in the pinned builder image, whose
# pacman resolves from the same dated Arch Linux Archive snapshot as the
# image, with CPU limited (APPMAGE_BUILD_CPUS, default 2).
# An allowlist entry with "source_date_epoch" is rebuilt bit for bit: makepkg stamps that time instead of
# now, so a fresh checkout rebuilds the exact pinned file (same sha256) instead of needing a download.
if [[ -f "$OVERRIDE_DIR/PKGBUILD" && ! -f "$OVERRIDE_DIR/config-fragment" ]]; then
  epoch="$(python3 -c 'import json,sys
for e in json.load(open(sys.argv[1]))["packages"]:
    if e["name"] == sys.argv[2] and "source_date_epoch" in e: print(e["source_date_epoch"])' \
    "$ROOT_DIR/mkosi.custom-packages/image-allowlist.json" "$NAME")"
  bash "$ROOT_DIR/scripts/ensure-shell-builder.sh"
  rm -rf "$BUILD_DIR"
  mkdir -p "$BUILD_DIR/src" "$REPO_DIR"
  cp "$OVERRIDE_DIR/PKGBUILD" "$BUILD_DIR/src/"
  [[ ! -d "$OVERRIDE_DIR/patches" ]] || cp "$OVERRIDE_DIR"/patches/*.patch "$BUILD_DIR/src/"
  echo "==> Building $NAME from its pinned PKGBUILD in appmage-shell-builder"
  docker run --rm --network host --cpus "${APPMAGE_BUILD_CPUS:-2}" \
    -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" -e EPOCH="$epoch" \
    -v "$BUILD_DIR:/workspace" -w /workspace appmage-shell-builder bash -euc '
      deps=$(cd src && source ./PKGBUILD && printf "%s " "${depends[@]}" "${makedepends[@]}" "${checkdepends[@]}")
      # archive.archlinux.org (the pinned snapshot) is one busy server: no 10 s connect timeout, three tries.
      for try in 1 2 3; do pacman -S --noconfirm --needed --disable-download-timeout base-devel $deps >/dev/null && break
        [[ $try == 3 ]] && exit 1; sleep 30; done
      useradd -m builder
      chown -R builder:builder /workspace
      su builder -c "cd /workspace/src && ${EPOCH:+SOURCE_DATE_EPOCH=$EPOCH} makepkg --noconfirm --cleanbuild"
      chown -R "$HOST_UID:$HOST_GID" /workspace'
  shopt -s nullglob
  built=("$BUILD_DIR"/src/*.pkg.tar.zst)
  shopt -u nullglob
  [[ ${#built[@]} -gt 0 ]] || { echo "Build produced no package artifacts." >&2; exit 1; }
  cp "${built[@]}" "$REPO_DIR/"
  echo "==> Published to $REPO_DIR (pin each in mkosi.custom-packages/image-allowlist.json):"
  for file in "${built[@]}"; do sha256sum "$file" | sed "s#  .*/#  #"; done
  exit 0
fi

if [[ ! -f "$OVERRIDE_DIR/config-fragment" && ! -d "$OVERRIDE_DIR/patches" ]]; then
  echo "$OVERRIDE_DIR has neither config-fragment nor patches/ -- an override that changes nothing isn't an override." >&2
  exit 2
fi

# The packaging is taken at one exact commit; its PKGBUILD carries the checksums of the sources.
source_commit="$(cat "$OVERRIDE_DIR/source-commit" 2>/dev/null || true)"
[[ "$source_commit" =~ ^[0-9a-f]{40}$ ]] || { echo "$OVERRIDE_DIR/source-commit must name the packaging commit (40 hex digits) that was reviewed." >&2; exit 2; }
source_repo="https://gitlab.archlinux.org/archlinux/packaging/packages/$NAME.git"
[[ ! -f "$OVERRIDE_DIR/source-repo" ]] || source_repo="$(<"$OVERRIDE_DIR/source-repo")"

echo "==> Building custom package override: $NAME"
echo "    Source: $source_repo"

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR" "$REPO_DIR"
# verified-by: the checkout of the reviewed commit, whose name is the hash of its content
git clone --no-checkout "$source_repo" "$BUILD_DIR/src"
git -C "$BUILD_DIR/src" checkout --detach "$source_commit"

if [[ -d "$OVERRIDE_DIR/patches" ]]; then
  for patch in "$OVERRIDE_DIR"/patches/*.patch; do
    [[ -e "$patch" ]] || continue
    echo "==> Applying $(basename "$patch")"
    (cd "$BUILD_DIR/src" && patch -p1 < "$patch")
  done
fi

if [[ -f "$OVERRIDE_DIR/config-fragment" ]]; then
  # Kernel-like PKGBUILDs (Arch's `linux` included) check in their own base
  # `config`/`config.x86_64` file and have prepare() copy it in as .config
  # before running `make olddefconfig` -- patching that base file directly,
  # before makepkg ever runs, is what actually reaches the build: there is
  # no reliable generic hook to intervene between a stock PKGBUILD's own
  # prepare() and build() steps. Each fragment line either replaces an
  # existing `KEY=...`/`# KEY is not set` line for the same KEY, or is
  # appended if the base config doesn't mention that KEY at all. Deferred
  # to a small Python script (not sed/awk) because Kconfig's `# KEY is not
  # set` form and quoted string values need real parsing, not line-prefix
  # matching, to target the right line reliably.
  config_files=("$BUILD_DIR"/src/config*)
  [[ -e "${config_files[0]}" ]] || { echo "No config/config.* file found in $source_repo -- is '$NAME' actually kernel-like? config-fragment only applies to packages that ship a base Kconfig file." >&2; exit 1; }
  python3 - "$OVERRIDE_DIR/config-fragment" "${config_files[@]}" <<'PYEOF'
import re, sys
fragment_path, *config_paths = sys.argv[1:]
fragment_lines = [l.strip() for l in open(fragment_path) if l.strip() and not l.strip().startswith("#")]
keys = {}
for line in fragment_lines:
    m = re.match(r"^(CONFIG_\w+)=", line)
    if m:
        keys[m.group(1)] = line
for config_path in config_paths:
    text = open(config_path).read().splitlines()
    remaining = dict(keys)
    out = []
    for line in text:
        m = re.match(r"^(CONFIG_\w+)=", line) or re.match(r"^# (CONFIG_\w+) is not set$", line)
        key = m.group(1) if m else None
        if key and key in remaining:
            out.append(remaining.pop(key))
        else:
            out.append(line)
    out.extend(remaining.values())
    open(config_path, "w").write("\n".join(out) + "\n")
    print(f"Applied {len(keys) - len(remaining)} fragment line(s) to {config_path}")
PYEOF
fi

# makepkg refuses to run as root, so build as an unprivileged user inside
# the disposable container -- never on the host, never touching the host's
# own package state. `make olddefconfig` (invoked by the PKGBUILD's own
# prepare() step) resolves any options the fragment's changes newly
# depend on or newly conflict with, same as it would for a manual `make
# menuconfig` edit.
cat > "$BUILD_DIR/build-in-container.sh" <<'INNER'
#!/usr/bin/env bash
set -euo pipefail
useradd -m builder
chown -R builder:builder /workspace
pacman -S --noconfirm --needed base-devel git bc
su builder -c 'cd /workspace/src && makepkg -s --noconfirm --skippgpcheck'  # the checksums in the reviewed PKGBUILD stay checked
INNER
chmod +x "$BUILD_DIR/build-in-container.sh"

bash "$ROOT_DIR/scripts/ensure-shell-builder.sh"
echo "==> Running build inside disposable $BUILDER_IMAGE container"
docker run --rm \
  -v "$BUILD_DIR:/workspace" \
  -w /workspace \
  "$BUILDER_IMAGE" \
  /workspace/build-in-container.sh

shopt -s nullglob
built=("$BUILD_DIR"/src/*.pkg.tar.zst)
shopt -u nullglob
[[ ${#built[@]} -gt 0 ]] || { echo "Build produced no package artifacts." >&2; exit 1; }

# mkosi's own PackageDirectories= handling (see mkosi.conf's [Content]
# section) copies matching *.pkg.tar.zst files out of this directory and
# builds its own internal repo index at build time -- no repo-add needed
# here, this just needs to be a plain directory of package files.
cp "${built[@]}" "$REPO_DIR/"

echo "==> Published to $REPO_DIR:"
printf '    %s\n' "${built[@]##*/}"
echo "==> Next: rebuild the image (just build-os) -- mkosi.conf's PackageDirectories="
echo "    picks this up automatically for any packages= entry already naming"
echo "    '$NAME', no other changes needed."
