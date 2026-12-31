#!/usr/bin/env bash
set -e
# Everything this script creates enters the image. A group-writable default
# (umask 0002) sealed /etc/subuid as 0664 on 2026-12-16, and account setup
# refuses an unsafe subuid file, so no user could log in.
umask 022
bash "$(dirname "$0")/check-custom-packages.sh" >&2
python3 "$(dirname "$0")/check-mkosi-extra-libs.py" >&2  # no unlicensed prebuilt .so under mkosi.extra/usr/lib (TASK-631)

PROFILE=$1
APPMAGE_IMAGE_PORTAL_URL="${2:-}"
[[ "$PROFILE" != *,* ]] || { echo "Use one composed mkosi profile, not a comma-separated profile list." >&2; exit 2; }
ARGS=(--profile "$PROFILE")
MKOSI_BIN="$(command -v mkosi)"
[[ -x "$MKOSI_BIN" ]] || { echo "mkosi is not installed for the current user." >&2; exit 127; }
# Fail in seconds, not after the app build: a tools tree cached from before
# the Arch snapshot cannot verify newer packages ("required key missing from
# keyring"). See project/workflows/build-inputs-maintenance.md.
scripts/build-inputs.sh check
# mkosi replaces an image of the same version, and the disk of a VM made on it fits only the old one.
# shellcheck source=lib/vm-disks.sh
source scripts/lib/vm-disks.sh
vm_image_check_build .runtime "dist/$PROFILE"/*_"$(cat mkosi.version)"*.raw || exit 1

# .secrets/build.env (git-ignored): local build settings, never keys. Release signing uses the
# hardware key only (below); the old 0.2 key folder (APPMAGE_KEYS_DIR) is never read.
[[ -f "$(pwd)/.secrets/build.env" ]] && { set -a; . "$(pwd)/.secrets/build.env"; set +a; }

# The official release image signs systemd-boot, its UKIs and their PCR policies with AppMage's
# hardware key, never key files; its tooling is not part of the public source. Dev builds keep
# mkosi's own throwaway key (mkosi.profiles/dev/mkosi.conf), so anyone can build and boot one.
if [[ "$PROFILE" == "release" ]]; then
    [[ -f scripts/release-keys/board-signing.sh ]] || { echo "Build refused: release builds are signed with AppMage's hardware key; build the dev profile (just build-os dev)." >&2; exit 1; }
    # shellcheck source=release-keys/board-signing.sh
    source scripts/release-keys/board-signing.sh
    board_env
    [[ -S "$APPMAGE_BOARD_SOCKET" ]] || { echo "Build refused: the card service is not running (just release-keys-card start)." >&2; exit 1; }
    [[ -s "$APPMAGE_BOARD_PIN_FILE" ]] || { echo "Build refused: no board PIN yet (just release-keys-pin)." >&2; exit 1; }
    sb_crt="$APPMAGE_BOARD_SB_CERT"
    ARGS+=(--secure-boot-key-source=provider:pkcs11 --secure-boot-key="$APPMAGE_BOARD_SB_URI"
           --secure-boot-certificate="$sb_crt"
           --sign-expected-pcr-key-source=provider:pkcs11 --sign-expected-pcr-key="$APPMAGE_BOARD_SB_URI"
           --sign-expected-pcr-certificate="$sb_crt"
           --environment=PCSCLITE_CSOCK_NAME="$APPMAGE_BOARD_SOCKET"
           --environment=PKCS11_PROVIDER_MODULE="$APPMAGE_BOARD_MODULE")
    echo "==> Release signing: hardware key (Secure Boot $(openssl x509 -in "$sb_crt" -noout -fingerprint -sha256 | cut -d= -f2 | cut -c1-23)...)"
    # The image trusts OS updates signed by these keys only (release-engineering.md §7).
    if ! compgen -G "mkosi.extra/usr/lib/appmage/update/trusted-keys/*.pem" >/dev/null; then
        echo "WARNING: no update signing key in mkosi.extra/usr/lib/appmage/update/trusted-keys/ --" >&2
        echo "         this image will refuse every OS update (fine for a test build, NOT for a real release)." >&2
    fi
fi

# Every invocation gets a private staging tree. Release additionally receives
# a tracked-file-only copy of mkosi.extra below. The sole ignored image input is
# the explicitly selected, profile-specific OAuth application credential file.
# Staged under .runtime/ (often a link to a dedicated build disk via
# APPMAGE_RUNTIME_DIR, same as mkosi's own CacheDirectory=) rather than
# /tmp -- a release build's rsync'd worktree copy plus mkosi's own scratch
# output easily runs into double-digit GB, which repeatedly filled the host's
# root partition to 0 bytes free when staged there instead (confirmed live
# 2026-09-07).
mkdir -p "$(pwd)/.runtime/build-tmp"
BUILD_ROOT="$(mktemp -d "$(pwd)/.runtime/build-tmp/appmage-build.XXXXXX")"
# The board PIN stays in memory (0600) through retries, signing the download
# and update packages, and publishing. It is removed after
# publishing with `just release-keys-pin clear`, and gone at the next reboot.
trap 'rm -rf "$BUILD_ROOT"' EXIT
BUILD_TREE="$BUILD_ROOT/tree"
SOURCE_ROOT="$(pwd)"
WORKTREE_ROOT="$SOURCE_ROOT"

# Image inputs must be declared in Git. Fail loudly when a legitimate new
# source file has not been added instead of silently omitting it.
mapfile -d '' -t UNTRACKED_INPUTS < <(git ls-files --others --exclude-standard -z)
if (( ${#UNTRACKED_INPUTS[@]} )); then
    printf 'Build refused: add or ignore every untracked file before building:\n' >&2
    printf '  %s\n' "${UNTRACKED_INPUTS[@]}" >&2
    exit 1
fi

# Inputs are copied with `rsync -a`, which keeps the working-tree mode. Web
# runtime files are read by several users (the greeter runs as its own UID), so
# a file written under a 077 umask breaks the login screen in the image
# (found 2026-11-30: two generated app registries were 0600).
mapfile -d '' -t UNREADABLE_INPUTS < <(git ls-files -z subsystems | xargs -0 -r sh -c 'find "$@" -maxdepth 0 -type f ! -perm -o+r -print0' sh)
if (( ${#UNREADABLE_INPUTS[@]} )); then
    printf 'Build refused: these files are not world-readable (chmod a+r them, and fix whatever wrote them):\n' >&2
    printf '  %s\n' "${UNREADABLE_INPUTS[@]}" >&2
    exit 1
fi

# Every docker invocation below runs with --user "$(id -u):$(id -g)" so
# container-produced files come out owned by the host user -- but a stray
# invocation without that flag (confirmed live 2026-08-23: the standalone
# `just build-remote-capture-poc` recipe was missing it, now fixed) leaves
# root-owned files under .runtime/build/, which then makes THIS script's own
# defensive `rm -rf` cleanups (see build-remote-capture-poc.sh) fail with a
# raw PermissionError and take down the whole build. Self-heal any such
# leftover contamination here, once, before it can do that -- rather than
# fail deep into the build with a confusing error every single time.
if [[ -n "$(find "$SOURCE_ROOT/.runtime/build" -maxdepth 4 -uid 0 -print -quit 2>/dev/null)" ]]; then
    echo "==> Found root-owned files under .runtime/build (stale docker output) -- reclaiming ownership..." >&2
    sudo chown -R "$(id -u):$(id -g)" "$SOURCE_ROOT/.runtime/build"
fi

if [[ "$PROFILE" == "release" ]]; then
    git diff --quiet && git diff --cached --quiet || { echo "Release builds require a clean tracked worktree." >&2; exit 1; }
    # Canonical path: .runtime is usually a symlink to the build disk, and
    # package/escape checks compare realpath() results against this root.
    mkdir -p "$BUILD_ROOT/source"
    SOURCE_ROOT="$(realpath "$BUILD_ROOT/source")"
    git ls-files -z | rsync -a --from0 --files-from=- ./ "$SOURCE_ROOT/"
    # Host-side build tooling (RPC transpile, backend staging) loads Babel from
    # system-ui-server's dependencies. The snapshot never copies the
    # workstation's ignored node_modules, so install them from the committed
    # lockfile, the same way production dependencies are installed below.
    bun install --cwd "$SOURCE_ROOT/subsystems/web-runtime/apps/system-ui-server" --frozen-lockfile
fi
mkdir -p "$BUILD_TREE/usr/share/appmage/web-runtime/apps"
mkdir -p "$BUILD_TREE/usr/local/bin"
mkdir -p "$BUILD_TREE/usr/lib/appmage/remote-sessiond"
mkdir -p "$BUILD_TREE/etc/appmage"
mkdir -p "$SOURCE_ROOT/.runtime/build"
# mkosi.conf's PackageDirectories= (see mkosi.custom-packages/README.md)
# requires this path to actually exist, even empty -- confirmed live
# 2026-08-22, mkosi errors out with "does not exist" otherwise. .runtime/
# is gitignored, so a fresh clone never has this until a build creates it.
mkdir -p "$SOURCE_ROOT/.runtime/custom-packages"
# A fresh checkout has none of the packages mkosi.conf names from that directory ("required" in
# mkosi.custom-packages/image-allowlist.json). Each is rebuilt bit for bit from its pinned recipe, so the
# allowlist's sha256 check below still holds.
while read -r file name; do
    [[ -f "$WORKTREE_ROOT/.runtime/custom-packages/$file" ]] && continue
    echo "==> Building required custom package $name (not in .runtime/custom-packages yet)"
    "$WORKTREE_ROOT/scripts/build-custom-package.sh" "$name"
done < <(python3 -c 'import json,sys
for e in json.load(open(sys.argv[1]))["packages"]:
    if e.get("required"): print(e["file"], e["name"])' "$WORKTREE_ROOT/mkosi.custom-packages/image-allowlist.json")
scripts/check-image-packages.py not-older "$PROFILE"  # no package is older than in the last release
# Dev images are signed with a local throwaway key (mkosi.profiles/dev/mkosi.conf), git-ignored at the
# repository root. A fresh checkout makes its own, as `mkosi genkey` would.
if [[ "$PROFILE" == "dev" && ! -f "$WORKTREE_ROOT/mkosi.key" && ! -f "$WORKTREE_ROOT/mkosi.crt" ]]; then
    ( umask 077
      openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 730 -keyout "$WORKTREE_ROOT/mkosi.key" \
          -out "$WORKTREE_ROOT/mkosi.crt" -subj "/CN=AppMageOS local dev image key" 2>/dev/null )
    chmod 0644 "$WORKTREE_ROOT/mkosi.crt"
    echo "==> Made a local dev image signing key: mkosi.key / mkosi.crt"
fi
install -m 0755 scripts/generate-etc-factory.py "$BUILD_TREE/usr/lib/appmage/appmage-etc-factory-generate"

install_online_accounts_credentials() {
    # One OAuth application is shared across dev and release: the shared
    # .secrets/online-accounts.env is used for both profiles. A profile-specific .secrets/online-accounts.<profile>.env is
    # still honoured when present, as an override, so a divergent setup can
    # be reinstated without a code change.
    local shared="$WORKTREE_ROOT/.secrets/online-accounts.env"
    local specific="$WORKTREE_ROOT/.secrets/online-accounts.${PROFILE}.env"
    local source
    local key value line
    local google_id=0 google_secret=0

    [[ "$PROFILE" == "dev" || "$PROFILE" == "release" ]] || {
        echo "Unsupported credential profile: $PROFILE" >&2
        exit 2
    }
    if [[ -f "$specific" && ! -L "$specific" ]]; then
        source="$specific"
    elif [[ -f "$shared" && ! -L "$shared" ]]; then
        source="$shared"
    elif [[ "$PROFILE" == "dev" ]]; then
        # A checkout without AppMage's OAuth application (any public clone) still builds a dev image;
        # signing in to Google accounts is then unavailable until you add your own client there.
        echo "==> No $shared: dev image without Online Accounts OAuth credentials (Google sign-in unavailable)." >&2
        return 0
    else
        echo "Build refused: missing $shared (or profile override $specific)" >&2
        echo "Provide the shared OAuth application credentials in that ignored file." >&2
        exit 1
    fi
    while IFS= read -r line || [[ -n "$line" ]]; do
        [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
        [[ "$line" =~ ^(APPMAGE_GOOGLE_CLIENT_ID|APPMAGE_GOOGLE_CLIENT_SECRET)=([^[:space:]].*)$ ]] || {
            echo "Build refused: $source contains an unsupported or empty entry." >&2
            exit 1
        }
        key="${BASH_REMATCH[1]}"
        value="${BASH_REMATCH[2]}"
        [[ "$value" != *$'\r'* ]] || { echo "Build refused: invalid carriage return in $source" >&2; exit 1; }
        case "$key" in
            APPMAGE_GOOGLE_CLIENT_ID) ((google_id+=1)) ;;
            APPMAGE_GOOGLE_CLIENT_SECRET) ((google_secret+=1)) ;;
        esac
    done < "$source"
    [[ "$google_id" -eq 1 && "$google_secret" -eq 1 ]] || {
        echo "Build refused: $source must define each Google client credential exactly once." >&2
        exit 1
    }
    install -m 0600 "$source" "$BUILD_TREE/etc/appmage/online-accounts.env"
    echo "==> Installed ${PROFILE} Online Accounts application credentials."
}

install_online_accounts_credentials

copy_indexed_tree() {
    local source_relative="$1" destination="$2" export_root
    export_root="$BUILD_ROOT/index-export"
    mkdir -p "$export_root" "$destination"
    git ls-files -z "$source_relative" | rsync -a --from0 --files-from=- "$SOURCE_ROOT/" "$export_root/"
    rsync -a --delete "$export_root/$source_relative/" "$destination/"
}

# Both profiles consume exactly the same index-declared common tree. Modified
# tracked files are included; ignored and untracked workstation files are not.
TRACKED_COMMON="$BUILD_ROOT/tracked-common"
mkdir -p "$TRACKED_COMMON"
git ls-files -z mkosi.extra | rsync -a --from0 --files-from=- ./ "$TRACKED_COMMON/"
rsync -a "$TRACKED_COMMON/mkosi.extra/" "$BUILD_TREE/"
# Secure Boot enrollment entry on the ESP (TASK-219): systemd-boot offers
# "Enroll Secure Boot keys: AppMageOS" in Setup Mode, which
# enrolls our certificate next to Microsoft's (never automatically:
# loader.conf says secure-boot-enroll manual). mkosi's own SecureBootAutoEnroll
# is off in both profiles because it enrolls ONLY our key, which removes
# Microsoft's and breaks Windows and Microsoft-signed option ROMs.
bash scripts/secureboot-enroll-files.sh "$PROFILE" "$BUILD_TREE/efi" "" "${sb_crt:-}"
# The certificate this image is signed with: by it the running system knows its own start program
# (appmage_secureboot_keys.IMAGE_CERTIFICATE), also a dev image's, whose local key can have any name.
install -D -m 0644 "${sb_crt:-$WORKTREE_ROOT/mkosi.crt}" "$BUILD_TREE/usr/share/appmage/secureboot/image-signing.crt"
# Later versions know a release's start program only by the list; a new key goes in before its first release.
if [[ "$PROFILE" == "release" ]] && ! PYTHONPATH=mkosi.extra/usr/lib/appmage python3 -B -c '
import pathlib, sys, appmage_secureboot_keys as keys
sys.exit(not keys.is_release_certificate(sys.argv[1], pathlib.Path(sys.argv[2])))' "$sb_crt" mkosi.extra/usr/share/appmage/secureboot/start-program-signers; then
    echo "Build refused: add the Secure Boot signing certificate to mkosi.extra/usr/share/appmage/secureboot/start-program-signers/ (keep the older ones)." >&2
    exit 1
fi
# A copy in /usr for the installed system (appmage_secureboot_keys.SHIPPED_KEYS): the update
# engine refreshes an older ESP's enrollment files from it, and once the ESP is mounted on
# /efi the image's own /efi copy is hidden.
if [[ -d "$BUILD_TREE/efi/loader/keys/AppMageOS" ]]; then
    install -d -m 0755 "$BUILD_TREE/usr/share/appmage/secureboot"
    rm -rf "$BUILD_TREE/usr/share/appmage/secureboot/AppMageOS"
    cp -a "$BUILD_TREE/efi/loader/keys/AppMageOS" "$BUILD_TREE/usr/share/appmage/secureboot/"
fi

# Runtime-facing agent docs (project/docs/ai-agent/ -- see that folder's own README for
# why these are separate from project/docs/architecture/, which is source-repo-only and
# never shipped to installed systems). Only tracked files, same convention as the
# mkosi.extra rsync just above.
scripts/check-source-rules.sh  # every check of the source tree; the same list as just sync and scripts/test-all.sh
# Speed and smoothness budget (TASK-659): every shell animation on the motion tokens, and the
# open-time budget checker itself. The live open-time budget runs per instance after a sync
# (just perf-budget --instance <n>), since timing needs a running session.
bun test --isolate subsystems/web-runtime/apps/system-ui-server/tests/motion-system.test.js scripts/test/perf-budget-check.test.mjs
if [[ "$PROFILE" == "release" ]]; then
    # TASK-241, release.md step 9a. Only incomplete coverage is waived.
    version=$(<mkosi.version)
    if [[ "$version" == 0.2.* || "$version" == 0.3.0 || "$version" == 0.3.1 || "$version" == 0.4.0 ]]; then
        node scripts/check-agent-app-coverage.mjs --prebuild --report-only
    else
        node scripts/check-agent-app-coverage.mjs --prebuild
    fi
fi
# The broader Creator scaffold/package/share qualification is deferred beyond
# v0.2. Its explicit release gate remains available for that later delivery;
# v0.2 agent app/Experience/OS operation is tracked separately by TASK-241.
mkdir -p "$BUILD_TREE/usr/share/doc/appmage/ai-agent"
git ls-files -z project/docs/ai-agent | rsync -a --from0 --files-from=- ./ "$TRACKED_COMMON/"
rsync -a --delete "$TRACKED_COMMON/project/docs/ai-agent/" "$BUILD_TREE/usr/share/doc/appmage/ai-agent/"
mkdir -p "$BUILD_TREE/usr/share/appmage/agent-contracts"
git ls-files -z project/agent-contracts/generated | rsync -a --from0 --files-from=- ./ "$TRACKED_COMMON/"
rsync -a --delete "$TRACKED_COMMON/project/agent-contracts/generated/" "$BUILD_TREE/usr/share/appmage/agent-contracts/"
mkdir -p "$BUILD_TREE/usr/share/appmage/creator"
install -m 0644 project/creator/coverage.yaml "$BUILD_TREE/usr/share/appmage/creator/coverage.yaml"

# New and live images scan safely even before networking is available. Keep
# the frequently updated, vendor-signed databases out of Git; FreshClam owns a
# validated build cache and the immutable image carries that exact baseline.
SIGNATURE_CACHE="$WORKTREE_ROOT/mkosi.cache/clamav-signatures"
scripts/fetch-clamav-signatures.sh "$SIGNATURE_CACHE"
mkdir -p "$BUILD_TREE/usr/share/appmage/security/signatures"
install -m 0644 "$SIGNATURE_CACHE/main.cvd" "$SIGNATURE_CACHE/daily.cvd" "$SIGNATURE_CACHE/bytecode.cvd" "$BUILD_TREE/usr/share/appmage/security/signatures/"

# Bun is a required OS runtime. Never rely on the ignored developer copy under
# mkosi.extra: fetch and checksum a pinned upstream release into this build.
# Ship both the default (AVX2-assuming) and official "baseline" (SSE4.2
# floor, no AVX2) builds -- confirmed live, 2026-08-21: the default build
# SIGILLs unconditionally on Goldmont/Atom-class CPUs (e.g. Pentium N4200),
# crash-looping appmage-machine-agent forever rather than degrading. /usr/bin/bun
# is a small dispatcher (not a fetched binary) so a portable-USB install
# picked up on different hardware re-checks AVX2 support on every boot
# rather than baking in a choice made on a different machine at build time.
mkdir -p "$BUILD_TREE/usr/lib/appmage/runtime"
scripts/fetch-bun.sh "$BUILD_TREE/usr/lib/appmage/runtime/bun-avx2" avx2
scripts/fetch-bun.sh "$BUILD_TREE/usr/lib/appmage/runtime/bun-baseline" baseline

# llama-server: the local-ai-engine LLM/embed inference runtime
# (project/docs/architecture/specs/local-ai-engine-architecture.md). Vulkan build for
# vendor-neutral GPU offload (AMD/Intel/NVIDIA all expose a Vulkan ICD without a vendor SDK);
# CPU inference works identically on the same binary when no GPU is present/offloaded. Baked
# into the image like bun -- model *files* are the mutable, per-machine-downloaded part
# (/var/lib/appmage/ai-models/), this binary is not.
scripts/fetch-llama-server.sh "$BUILD_TREE/usr/lib/appmage/llama"

# silero_vad.onnx: the shared VAD model local-speech-server's STT mode uses to segment audio
# before offline Moonshine decode (same rationale as above -- bundled infra, not a per-machine
# download). Mirrors the wakeword model's already-bundled-with-the-image precedent.
mkdir -p "$BUILD_TREE/usr/share/appmage/models/silero-vad"
scripts/fetch-silero-vad.sh "$BUILD_TREE/usr/share/appmage/models/silero-vad"

# The checked speech libraries of wakeword-server and local-speech-server. Fetched before the first program is compiled,
# so that a missing network stops the build at once.
"$SOURCE_ROOT/scripts/fetch-sherpa-onnx.sh"

# The local voice: engine source, English model and voices, each compared with its SHA-256. fetch-moonshine.sh stages them.
node "$SOURCE_ROOT/scripts/fetch-speech-inputs.mjs"

# desync: content-addressed chunk transport for the delta OS-update client
# (TASK-229). `desync extract` on the client reconstructs the inactive root
# slot from remote chunks + the active root as a seed. Pinned static Go
# binary; the update-artifact caibx indexes are downloaded on demand, not
# baked (the running image's own root.caibx can only exist after mkosi's
# repart step writes the final erofs partition).
scripts/fetch-desync.sh "$BUILD_TREE/usr/lib/appmage/desync"
cat > "$BUILD_TREE/usr/bin/bun" <<'BUN_DISPATCH'
#!/usr/bin/env bash
# Generated by scripts/build-os.sh -- do not edit directly.
# Dispatches to the AVX2 or baseline (SSE4.2-floor) Bun build depending on
# what this specific machine's CPU actually supports. Cheap (a single
# /proc/cpuinfo grep), read-only, and safe to run on every invocation --
# this is process dispatch, not filesystem topology, so it does not violate
# the "no storage decisions at boot" rule this OS otherwise holds to.
# Resolved relative to this script's own location, not a hardcoded /usr --
# build-os.sh itself invokes this same file as
# "$BUILD_TREE/usr/bin/bun" (for the staged bun-install step below) before
# the image is ever booted, so an absolute /usr/lib/... target would look
# on the build host's real root instead of the staging tree and fail.
runtime_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../lib/appmage/runtime" && pwd)"
if grep -qm1 '\bavx2\b' /proc/cpuinfo 2>/dev/null; then
  exec "$runtime_dir/bun-avx2" "$@"
else
  exec "$runtime_dir/bun-baseline" "$@"
fi
BUN_DISPATCH
chmod 0755 "$BUILD_TREE/usr/bin/bun"

# The image's portal URL: scripts/lib/image-portal-url.sh (dev images: the dev portal's
# https origin; distributable profiles: the public portal). Enrollment can still persist a
# per-machine portal URL after first boot; OSSupernet.getPortalUrl() resolves it.
# shellcheck source=lib/image-portal-url.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/image-portal-url.sh"
APPMAGE_IMAGE_PORTAL_URL="$(image_portal_url "$PROFILE" "$APPMAGE_IMAGE_PORTAL_URL")" || exit 2
printf 'APPMAGE_PORTAL_URL=%s\n' "$APPMAGE_IMAGE_PORTAL_URL" > "$BUILD_TREE/etc/appmage/endpoints.env"
chmod 0644 "$BUILD_TREE/etc/appmage/endpoints.env"

# Inject a workspace-local public key into development builds only. The private
# key remains under the ignored .runtime directory and never enters an image.
if [[ "$PROFILE" == "dev" ]]; then
    DEV_SSH_DIR="$(pwd)/.runtime/ssh"
    DEV_SSH_KEY="$DEV_SSH_DIR/appmage-dev"
    mkdir -p "$DEV_SSH_DIR"
    if [[ ! -f "$DEV_SSH_KEY" ]]; then
        ssh-keygen -q -t ed25519 -N "" -C "appmage-dev-workspace" -f "$DEV_SSH_KEY"
    fi
    mkdir -p "$BUILD_TREE/root/.ssh"
    cp "$DEV_SSH_KEY.pub" "$BUILD_TREE/root/.ssh/authorized_keys"
    chmod 0700 "$BUILD_TREE/root/.ssh"
    chmod 0600 "$BUILD_TREE/root/.ssh/authorized_keys"
fi

# Stamp the release version and an auto-generated build ID into os-release.
# mkosi.version is the single source of truth for VERSION_ID (see
# project/docs/architecture/specs/release-engineering.md) — never hand-edit
# mkosi.extra/etc/os-release's version fields, they're overwritten here on
# every build. BUILD_ID is fully automatic (date + short commit) and carries
# no versioning meaning of its own; it exists purely for build traceability.
VERSION="$(tr -d '[:space:]' < mkosi.version)"
BUILD_ID="$(date -u +%Y%m%d).$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
mkdir -p "$BUILD_TREE/etc"
cp mkosi.extra/etc/os-release "$BUILD_TREE/etc/os-release"
{
    echo "VERSION_ID=${VERSION}"
    echo "IMAGE_VERSION=${VERSION}"
    echo "BUILD_ID=${BUILD_ID}"
} >> "$BUILD_TREE/etc/os-release"
# What this image is, for the update engine: its place in the release order (the lowest release it may
# ever install), its channel and when it was built. Inside the verity-protected root.
python3 scripts/update-metadata.py image "$BUILD_TREE/usr/lib/appmage/release.json" "$PROFILE"
chmod 0644 "$BUILD_TREE/usr/lib/appmage/release.json"
# Development images also accept extensions signed with this workspace's own key (signed_artifacts.py):
#   APPMAGE_UPDATE_SIGNING_KEY=.runtime/extension-dev-key/dev.key \
#   APPMAGE_TRUSTED_KEYS_DIR=.runtime/extension-dev-key/public scripts/publish-subsystems.sh <name>
if [[ "$PROFILE" == "dev" ]]; then
    scripts/ensure-extension-dev-key.sh "$(pwd)/.runtime/extension-dev-key"
    install -D -m 0644 .runtime/extension-dev-key/public/dev.pem "$BUILD_TREE/usr/lib/appmage/update/development-keys/dev.pem"
fi
# Recorded so packaging publishes the ID that is actually inside the image,
# not whatever HEAD has moved to by the time the build finishes.
mkdir -p .runtime && printf '%s\n' "$BUILD_ID" > ".runtime/build-id-${PROFILE}"

echo "==> Preparing temporary build tree for mkosi..."

# Run host-side RPC transpiler to guarantee up-to-date `.transpiled.mjs` files
echo "    - Transpiling RPC files on host..."
(cd "$SOURCE_ROOT" && bun scripts/transpile-rpcs.mjs)

# Compile custom native Rust binaries inside Docker
echo "    - Compiling custom native binaries inside Docker..."
scripts/ensure-shell-builder.sh
OPT_DATA_MOUNT=""
if [ -d "/opt-data" ]; then
    OPT_DATA_MOUNT="-v /opt-data:/opt-data"
fi
# .runtime is commonly a symlink to external storage (see mkosi.conf's own
# comments on this -- turning it into a symlink instead of editing tracked
# config is the supported way to move build state off the primary disk).
# Only $SOURCE_ROOT is bind-mounted into the container below, so that
# symlink dangles inside the container's mount namespace: CARGO_HOME then
# points at a path that "exists" (the symlink itself) but can't actually be
# created through, producing a confusing "File exists" error from cargo.
# Bind-mount the symlink's real target at the same host path too, so it
# resolves identically inside and outside the container.
if [ -L "$SOURCE_ROOT/.runtime" ]; then
    RUNTIME_TARGET="$(readlink -f "$SOURCE_ROOT/.runtime")"
    if [ -d "$RUNTIME_TARGET" ] && [ "$RUNTIME_TARGET" != "$SOURCE_ROOT/.runtime" ]; then
        OPT_DATA_MOUNT="$OPT_DATA_MOUNT -v $RUNTIME_TARGET:$RUNTIME_TARGET"
    fi
fi
# Rust build output lives under .runtime (a plain folder, or a link to
# APPMAGE_RUNTIME_DIR), never inside crate folders (scripts/lib/cargo-target.sh). A release snapshot already sits under
# .runtime/build-tmp and is deleted afterwards, so it builds clean in place.
source "$WORKTREE_ROOT/scripts/lib/cargo-target.sh"
cargo_target_guard "$WORKTREE_ROOT"
if [[ "$SOURCE_ROOT" == "$WORKTREE_ROOT" ]]; then
    cargo_target_link_all "$SOURCE_ROOT"
    OPT_DATA_MOUNT="$OPT_DATA_MOUNT $(cargo_target_mount_args "$SOURCE_ROOT")"
fi
# Answering the administrator's password dialog for tooling is compiled in for development images only.
SHELL_FEATURES=""
if [[ "$PROFILE" == "dev" ]]; then SHELL_FEATURES="--features dev-dialog-automation"; fi
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/shell appmage-shell-builder cargo build --release --locked $SHELL_FEATURES
# Its rules for pages, windows and the OS bridge are tested only here (and by just test-shell): a failure stops the build.
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/shell appmage-shell-builder cargo test --locked $SHELL_FEATURES
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/pty-helper appmage-shell-builder cargo build --release --locked
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/pam-auth-helper appmage-shell-builder cargo build --release --locked
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/session-agent appmage-shell-builder cargo build --release --locked
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/file-index appmage-shell-builder cargo build --release --locked
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/wakeword-server appmage-shell-builder cargo build --release --locked
# Built without network. A release builds in a fresh copy with an empty cache, so its locked crates are loaded first.
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/local-speech-server appmage-shell-builder cargo fetch --locked
docker run --pull=never --rm --network none --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/local-speech-server appmage-shell-builder cargo build --release --locked --offline
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/etc-sync appmage-shell-builder cargo build --release --locked
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/platform-capabilities appmage-shell-builder cargo build --release --locked
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/web-runtime/appmage-streamd appmage-shell-builder cargo build --release --locked
# AppMage mesh daemon (TASK-831): built here, never copied prebuilt into mkosi.extra.
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace/subsystems/mesh/meshd appmage-shell-builder cargo build --release --locked --target-dir /workspace/subsystems/mesh/target
# The licences of the crates in these programs; stops at a crate we may not ship.
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace appmage-shell-builder \
    sh -c 'mkdir -p .runtime/build && exec python3 scripts/rust-notices.py .runtime/build/rust-notices.txt'
# Helper scripts resolve their output paths from their own location or from
# APPMAGE_SOURCE_ROOT. Run them against $SOURCE_ROOT so a release build's
# outputs land in its snapshot copy, where the install steps below read them,
# not in the developer worktree (failed the first release build after the
# prebuilt viewer binary stopped being tracked, 2026-11-30).
"$SOURCE_ROOT/scripts/build-spice-viewer.sh"
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace appmage-shell-builder \
    cc -O2 -Wall -Wextra -Werror subsystems/web-runtime/remote-sessiond/pam_session.c \
    -o .runtime/build/appmage-remote-pam-session -lpam
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace appmage-shell-builder \
    scripts/build-remote-input.sh .runtime/build/appmage-remote-inputd
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home -v "$SOURCE_ROOT":/workspace $OPT_DATA_MOUNT -w /workspace appmage-shell-builder \
    scripts/build-remote-capture-poc.sh
APPMAGE_SOURCE_ROOT="$SOURCE_ROOT" scripts/build-voip-module.sh
# TensorFlow Lite C library for the wake-word daemon, built from pinned TensorFlow source in
# its own pinned container (mkosi.custom-packages/tflite-c, TASK-631). Cached in the worktree's
# .runtime by recipe hash, so only a recipe change rebuilds it.
TFLITE_OUT="$(APPMAGE_SOURCE_ROOT="$SOURCE_ROOT" APPMAGE_RUNTIME_DIR="$WORKTREE_ROOT/.runtime" "$SOURCE_ROOT/scripts/build-tflite-c.sh")"

# Install custom native binaries to the build tree
echo "    - Copying compiled custom binaries to build tree..."
mkdir -p "$BUILD_TREE/usr/bin"
cp "$SOURCE_ROOT/subsystems/web-runtime/shell/target/release/shell" "$BUILD_TREE/usr/bin/shell"
cp "$SOURCE_ROOT/subsystems/web-runtime/pty-helper/target/release/appmage-pty-helper" "$BUILD_TREE/usr/bin/appmage-pty-helper"
cp "$SOURCE_ROOT/subsystems/web-runtime/pam-auth-helper/target/release/appmage-pam-auth" "$BUILD_TREE/usr/bin/appmage-pam-auth"
cp "$SOURCE_ROOT/subsystems/web-runtime/session-agent/target/release/appmage-session-agent" "$BUILD_TREE/usr/bin/appmage-session-agent"
cp "$SOURCE_ROOT/subsystems/web-runtime/file-index/target/release/appmage-file-index" "$BUILD_TREE/usr/bin/appmage-file-index"
cp "$SOURCE_ROOT/subsystems/web-runtime/wakeword-server/target/release/appmage-wakeword-server" "$BUILD_TREE/usr/bin/appmage-wakeword-server"
install -D -m 0644 "$TFLITE_OUT/libtensorflowlite_c.so" "$BUILD_TREE/usr/lib/appmage/wakeword/libtensorflowlite_c.so"
mkdir -p "$BUILD_TREE/usr/share/licenses/appmage-tflite-c"
install -m 0644 "$TFLITE_OUT"/licenses/* "$TFLITE_OUT/provenance.json" "$BUILD_TREE/usr/share/licenses/appmage-tflite-c/"
"$SOURCE_ROOT/scripts/fetch-moonshine.sh" "$BUILD_TREE"
mkdir -p "$BUILD_TREE/usr/lib/appmage/local-speech-server"
cp "$SOURCE_ROOT/subsystems/web-runtime/local-speech-server/target/release/appmage-local-speech-server" "$BUILD_TREE/usr/lib/appmage/local-speech-server/appmage-local-speech-server"
cp "$SOURCE_ROOT/subsystems/web-runtime/spice-viewer/bin/appmage-spice-viewer" "$BUILD_TREE/usr/bin/appmage-spice-viewer"
cp "$SOURCE_ROOT/subsystems/web-runtime/etc-sync/target/release/appmage-etc-sync" "$BUILD_TREE/usr/lib/appmage/appmage-etc-sync"
cp "$SOURCE_ROOT/subsystems/platform-capabilities/target/release/appmage-platform-capabilities" "$BUILD_TREE/usr/lib/appmage/appmage-platform-capabilities"
cp "$SOURCE_ROOT/subsystems/web-runtime/appmage-streamd/target/release/appmage-streamd" "$BUILD_TREE/usr/bin/appmage-streamd"
install -m 0755 "$SOURCE_ROOT/subsystems/mesh/target/release/appmage-meshd" "$BUILD_TREE/usr/bin/appmage-meshd"
install -D -m 0644 "$SOURCE_ROOT/.runtime/build/rust-notices.txt" "$BUILD_TREE/usr/share/licenses/appmage-rust-crates/NOTICE.txt"
install -m 0755 scripts/hardware-report.sh "$BUILD_TREE/usr/bin/appmage-hardware-report"
install -m 0755 mkosi.extra/usr/bin/appmage-remote-sessiond "$BUILD_TREE/usr/bin/appmage-remote-sessiond"
install -m 0755 mkosi.extra/usr/bin/appmage-clipboard-sync "$BUILD_TREE/usr/bin/appmage-clipboard-sync"
install -m 0755 "$SOURCE_ROOT/.runtime/build/appmage-remote-pam-session" "$BUILD_TREE/usr/lib/appmage/appmage-remote-pam-session"
install -m 0755 "$SOURCE_ROOT/.runtime/build/appmage-remote-inputd" "$BUILD_TREE/usr/lib/appmage/appmage-remote-inputd"
copy_indexed_tree subsystems/web-runtime/remote-sessiond "$BUILD_TREE/usr/lib/appmage/remote-sessiond"
# Experience Runtime host assets: ExperienceRuntimeService serves/reads these from
# /usr/share/appmage/experience-host/assets (fixed path); they were previously
# never installed into the image at all.
copy_indexed_tree subsystems/web-runtime/experience-host/assets "$BUILD_TREE/usr/share/appmage/experience-host/assets"

# Install the self-contained AppMage Plymouth theme on the root filesystem.
# mkosi.initrd.conf separately overlays the same theme into the UKI initrd;
# never replace package-owned Arch or spinner assets as a branding mechanism.
mkdir -p "$BUILD_TREE/usr/share/plymouth/themes/appmage"
cp mkosi.extra/usr/share/plymouth/themes/appmage/appmage.plymouth \
   "$BUILD_TREE/usr/share/plymouth/themes/appmage/"
install -m 0644 mkosi.extra/usr/share/plymouth/themes/appmage/watermark.png \
    "$BUILD_TREE/usr/share/plymouth/themes/appmage/watermark.png"
install -m 0644 mkosi.extra/usr/share/plymouth/themes/appmage/animation-0001.png \
    "$BUILD_TREE/usr/share/plymouth/themes/appmage/animation-0001.png"

scripts/check-boot-branding.sh
scripts/check-remote-session-build.sh
scripts/check-portable-write-policy.sh

# 1. Copy apps (excluding git and tests)
echo "    - Copying web-runtime apps..."
copy_indexed_tree subsystems/web-runtime/apps/system-ui-server "$BUILD_TREE/usr/share/appmage/web-runtime/apps/system-ui-server"
rm -rf "$BUILD_TREE/usr/share/appmage/web-runtime/apps/system-ui-server/tests"
# Themes spec §3/§7: the App Store themes' pictures belong to their Store packages, not the image;
# only their manifests ship (so a person already using one keeps it).
rm -rf "$BUILD_TREE"/usr/share/appmage/web-runtime/apps/system-ui-server/src/server/defaults/themes-store/*/wallpapers
# R2 (image-size-and-partition-layout.md §1): a Univer test bundle nothing shipped loads.
rm -f "$BUILD_TREE/usr/share/appmage/web-runtime/apps/system-ui-server/src/client/components/app-shell/test_umd2.js"

# Independent built-ins retain their source, canonical docs and tests. Only
# Git-declared package inputs enter this tree; never copy ignored node_modules.
for manifest in "$SOURCE_ROOT"/subsystems/web-runtime/apps/*/app.json; do
    [[ -f "$manifest" ]] || continue
    package_name="$(basename "$(dirname "$manifest")")"
    copy_indexed_tree "subsystems/web-runtime/apps/$package_name" "$BUILD_TREE/usr/share/appmage/web-runtime/apps/$package_name"
done
node "$SOURCE_ROOT/scripts/stage-app-backends.mjs" "$SOURCE_ROOT" "$BUILD_TREE/usr/share/appmage/web-runtime"
for sdk in "$SOURCE_ROOT"/subsystems/web-runtime/packages/*/package.json; do
    [[ -f "$sdk" ]] || continue
    sdk_name="$(basename "$(dirname "$sdk")")"
    copy_indexed_tree "subsystems/web-runtime/packages/$sdk_name" "$BUILD_TREE/usr/share/appmage/web-runtime/packages/$sdk_name"
done
node "$SOURCE_ROOT/scripts/install-app-package-links.mjs" "$BUILD_TREE/usr/share/appmage/web-runtime"

# .transpiled.mjs files are a build artifact (regenerated fresh by the
# "Transpiling RPC files on host" step above, against $SOURCE_ROOT), not
# source -- deliberately gitignored, so copy_indexed_tree's git-tracked-
# only copy above never includes them. Copy them explicitly here instead
# of relying on git tracking for this one tree. A real bug (twice, across
# two separate rebuilds, including one with mkosi's cache cleared) taught
# this the hard way: a new RPC file's transpiled sibling silently never
# reached any built image before this explicit step existed.
for rpc_source in "$SOURCE_ROOT"/subsystems/web-runtime/apps/system-ui-server/src/server/rpc/*.js; do
    [[ -f "$rpc_source" ]] || continue
    cp "$rpc_source.transpiled.mjs" "$BUILD_TREE/usr/share/appmage/web-runtime/apps/system-ui-server/src/server/rpc/"
done

# Reproducible controller batches are part of the Technical Preview contract,
# not development-only fixtures. Installed and live images need the same smoke
# paths that qualified the development VM.
mkdir -p "$BUILD_TREE/usr/share/appmage/ui-controller/batches"
copy_indexed_tree tests/ui/batches "$BUILD_TREE/usr/share/appmage/ui-controller/batches"


# 2. Install the narrow OS gateway/session runtime (user-session-server)
APPMAGE_SOURCE_ROOT="$SOURCE_ROOT" scripts/install-user-session-server.sh "$BUILD_TREE"

# 3. Resolve production dependencies from committed Bun lockfiles inside the
# private staging tree. Never copy the workstation's ignored node_modules.
# The WhatsApp bridge (staged by install-user-session-server.sh) imports
# baileys at runtime; without its dependencies a clean image cannot link
# WhatsApp (image-size-and-partition-layout.md §7).
echo "    - Installing locked production dependencies in staging..."
for app_dir in system-ui-server user-session-server whatsapp-bridge; do
    staged_app="$BUILD_TREE/usr/share/appmage/web-runtime/apps/$app_dir"
    "$BUILD_TREE/usr/bin/bun" install --cwd "$staged_app" --frozen-lockfile --production
done
# R10 (image-size-and-partition-layout.md §1): source maps and type
# definitions in shipped node_modules are never loaded at runtime (~57 MiB).
find "$BUILD_TREE/usr/share/appmage/web-runtime" -path '*/node_modules/*' -type f \
    \( -name '*.js.map' -o -name '*.mjs.map' -o -name '*.cjs.map' -o -name '*.css.map' \
       -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete

# 4. Ensure guest os-cfg wrapper is set up. One place on every machine (just sync uses the
# same): the Assistant's permission rules and sandbox name /usr/bin/os-cfg.
rm -f "$BUILD_TREE/usr/bin/os-cfg"
cat > "$BUILD_TREE/usr/bin/os-cfg" <<'WRAPPER'
#!/usr/bin/env bash
cd /usr/share/appmage/web-runtime/apps/system-ui-server
exec /usr/bin/bun src/bin/os-cfg.js "$@"
WRAPPER
chmod +x "$BUILD_TREE/usr/bin/os-cfg"

# Ensure all permissions are correct for copying: readable by every user, and
# writable by nobody but the owner whatever the working tree's modes were.
# This tree carries every tracked mkosi.extra file and is passed to mkosi as
# the last extra tree, so its modes also win over mkosi's own direct read of
# mkosi.extra (a checkout made under umask 0002 has 0664 files there;
# 2026-12-16: /etc/subuid sealed 0664). mkosi.postinst additionally seals
# /etc/subuid and /etc/subgid 0644.
chmod -R a+rX,go-w "$BUILD_TREE"
# The Online Accounts client secret stays root's: systemd reads it for user-session-server@.service
# before it changes to the person (check-staged-image-tree.py checks every such file).
[[ ! -e "$BUILD_TREE/etc/appmage/online-accounts.env" ]] || chmod 0600 "$BUILD_TREE/etc/appmage/online-accounts.env"
# No link out of the image (e.g. node_modules into a developer checkout), no
# linked node_modules, no group/world-writable file.
# TASK-910 (disk-encryption-and-home-storage.md §5.3): every UKI also carries
# a PCR signature for the enter-initrd phase only, made with the disk-unlock
# key, through the ukify wrapper mkosi finds first on this search path. The
# image gets the public key only.
PCR_TOOLS_DIR="$BUILD_ROOT/pcr-tools"
scripts/prepare-pcr-unlock-key.sh "$PROFILE" "$PCR_TOOLS_DIR" "$BUILD_TREE"
ARGS+=(--extra-search-path="$PCR_TOOLS_DIR")
# Ask the real ukify now whether it takes our boot phases: otherwise the build only fails after the whole image is made.
# (A fresh checkout has no tools tree yet; there mkosi makes it first.) As root, like the image itself: Ubuntu's AppArmor
# setting refuses mkosi's sandbox to a normal user. -B: no cache files of root's in the temporary folder.
if [[ -d mkosi.tools ]]; then sudo "$MKOSI_BIN" sandbox -- python3 -B "$PCR_TOOLS_DIR/ukify" check-phases; fi

python3 scripts/check-staged-image-tree.py "$BUILD_TREE"

# Refuse known development state, secrets, and provenance regressions before
# mkosi can seal the staged tree into an image.
scripts/check-build-provenance.sh "$PROFILE" "$BUILD_TREE"
scripts/generate-build-manifest.py "$PROFILE" "$BUILD_TREE" ".runtime/build-manifests/$PROFILE-staged-root.json"

# mkosi reads PackageDirectories from the invocation directory for both profiles.
python3 scripts/just/webkit-admission.py check
# Every package file there must be pinned in mkosi.custom-packages/image-allowlist.json
# (name, version, sha256); an unreviewed candidate fails the build
# (image-size-and-partition-layout.md §7).
python3 scripts/check-custom-package-allowlist.py

# Run build-os command with the generated tree.
echo "Running: sudo $MKOSI_BIN --profile $PROFILE --extra-tree=$BUILD_TREE -f"
EXTRA_TREES=(--extra-tree="$BUILD_TREE")
# mkosi refuses a workspace inside its build sources (this checkout). mkosi.conf puts it in .runtime,
# which is fine when .runtime links to another disk; when .runtime is a plain folder in the checkout
# (a fresh clone), use one outside it.
if [[ "$(realpath .runtime)/" == "$(realpath .)/"* ]]; then
    MKOSI_WORKSPACE="${XDG_CACHE_HOME:-$HOME/.cache}/appmageos/mkosi.workspace"
    mkdir -p "$MKOSI_WORKSPACE"
    ARGS+=(--workspace-directory="$MKOSI_WORKSPACE")
    echo "==> mkosi workspace: $MKOSI_WORKSPACE (.runtime is inside the checkout)"
fi
# mkosi runs as root and would create this folder as root's; the package list below is written as the person.
mkdir -p "dist/$PROFILE"
[[ -O "dist/$PROFILE" ]] || sudo chown "$(id -u):$(id -g)" "dist/$PROFILE"
scripts/check-image-packages.py prepare "dist/$PROFILE"
# mkosi downloads every package from archive.archlinux.org (the pinned snapshot), one busy server
# that sometimes stalls a download; pacman then gives up on the whole transaction. Retry only that
# failure, up to three times: packages already downloaded stay in the mkosi cache.
MKOSI_LOG="$BUILD_ROOT/mkosi.log"
# The pinned packages are checked with Arch's current packager keys, beside the ones of the snapshot.
source "$SOURCE_ROOT/scripts/lib/arch-keyring.sh"
KEYRING_TREE="$(arch_keyring_tree "$WORKTREE_ROOT/.runtime/arch-keyring")" || { echo "The Arch packager keys could not be fetched." >&2; exit 1; }
ARGS+=(--sandbox-tree "$KEYRING_TREE" --tools-tree-sandbox-tree "$KEYRING_TREE")
vm_image_check_build .runtime "dist/$PROFILE"/*_"$(cat mkosi.version)"*.raw || exit 1  # a VM may have been started since
for try in 1 2 3; do
    set +e
    sudo "$MKOSI_BIN" "${ARGS[@]}" "${EXTRA_TREES[@]}" -f 2>&1 | tee "$MKOSI_LOG"
    status=${PIPESTATUS[0]}
    set -e
    (( status == 0 )) && break
    if (( try < 3 )) && grep -q "failed retrieving file\|failed to retrieve some files" "$MKOSI_LOG"; then
        echo "==> mkosi could not download some packages (attempt $try of 3); retrying in 60 s..." >&2
        sleep 60
        continue
    fi
    if grep -q "is unknown trust\|PGP signature" "$MKOSI_LOG"; then
        echo "==> A package's signature was refused. If a packager's key has run out, renew the pinned list: scripts/lib/arch-keyring.sh." >&2
    fi
    exit "$status"
done

# The generated tree is deliberately disposable and never an implicit input to
# another build. mkosi's package cache provides download acceleration.
echo "==> Build completed from freshly staged inputs."

# Release-size gate (TASK-214): root quietly grew from ~4GiB to ~5.8GiB
# (93% of its own fixed partition) before anyone noticed. The per-directory
# budget already ran in mkosi.finalize; this checks the built partitions
# against the supported-install floors, without sudo. Same lookup pattern
# run-vm.sh already uses to find the newest built image for a profile.
IMAGE_DIR="dist/$PROFILE"
[[ -d "$IMAGE_DIR" ]] || IMAGE_DIR="dist"
# What is really in the image, compared with the snapshot; the source code of a release is published from this list.
# When something doesn't match, the image stays, marked as not releasable, and the build fails.
scripts/check-image-packages.py list "$IMAGE_DIR"
LATEST_IMAGE="$(ls -t "$IMAGE_DIR"/*.raw 2>/dev/null | head -n1 || true)"
if [[ -n "$LATEST_IMAGE" ]]; then
    scripts/check-image-size-budget.sh "$LATEST_IMAGE"
else
    echo "==> Skipping image-size budget check: no .raw output found under $IMAGE_DIR" >&2
fi
