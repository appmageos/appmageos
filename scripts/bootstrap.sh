#!/usr/bin/env bash
# Prepare a fresh clone of AppMageOS for `just build-os dev` and for running a dev VM.
# Idempotent: re-run it at any time; it only installs or creates what is missing.
#
#   ./scripts/bootstrap.sh            install host packages (asks for sudo), then set up the checkout
#   ./scripts/bootstrap.sh --check    report only; install nothing
#
# Supported hosts: Ubuntu 24.04+/Debian 13+, Fedora 41+, Arch Linux. x86_64 only.
# It installs: a container engine (Docker, or Podman when Docker is absent), just, git, rsync, jq, curl,
# Python 3 + pipx, Node.js 22+ (the pinned LTS from nodejs.org when the distribution's is older), QEMU + OVMF + swtpm, sshpass, OpenSSL, ClamAV (freshclam/sigtool fetch and check
# the image's signature baseline), pacman + the Arch keyring (mkosi builds its Arch tools tree with
# them); Bun and mkosi (and just, when the distribution's is too old) at the versions the build
# pins; then creates .runtime and builds the pinned builder container.
#
# Build output goes to .runtime: a plain folder in the checkout, or a link to $APPMAGE_RUNTIME_DIR when
# that is set (for example a fast external disk). Measured needs for one dev build: Rust output 12 GB,
# mkosi package cache 5.5 GB, mkosi tools tree 1.5 GB, builder image 4 GB, image output 5 GB, plus build
# scratch: about 35 GB free; 60 GB recommended, with room for a dev VM and a second image. Builds refuse to start with less than 8 GB free there.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"
CHECK_ONLY=0
[[ "${1:-}" == "--check" ]] && CHECK_ONLY=1
[[ "${1:-}" == "-h" || "${1:-}" == "--help" ]] && { sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }

# Versions the build is known to work with (see project/docs/developer for how they are moved).
MKOSI_REF="b9d4c0623975d75788627c114147be394939c7cb"   # mkosi commit that built 0.3.0
NODE_MIN_MAJOR=22
MIN_FREE_GB=35
MIN_RAM_GB=8

say()  { printf '==> %s\n' "$*"; }
ok()   { printf '    ok    %s\n' "$*"; }
warn() { printf '    warn  %s\n' "$*" >&2; WARNINGS=$((WARNINGS + 1)); }
fail() { printf '    FAIL  %s\n' "$*" >&2; FAILURES=$((FAILURES + 1)); }
WARNINGS=0 FAILURES=0
have() { command -v "$1" >/dev/null 2>&1; }

[[ "$(uname -m)" == "x86_64" ]] || { echo "AppMageOS builds on x86_64 hosts only." >&2; exit 1; }
[[ $EUID -ne 0 ]] || { echo "Run this as your normal user; it asks for sudo when it needs it." >&2; exit 1; }

# ── 1. host packages ─────────────────────────────────────────────────────────────────────────────────────────
. /etc/os-release
FAMILY=""
case " ${ID} ${ID_LIKE:-} " in
    *" arch "*) FAMILY=arch ;;
    *" fedora "*|*" rhel "*) FAMILY=fedora ;;
    *" debian "*|*" ubuntu "*) FAMILY=debian ;;
esac

install_packages() {
    case "$FAMILY" in
        debian)
            sudo apt-get update
            sudo apt-get install -y git rsync jq curl ca-certificates python3 python3-venv pipx xz-utils unzip \
                qemu-system-x86 qemu-utils ovmf swtpm swtpm-tools sshpass just zstd openssl clamav clamav-freshclam pacman-package-manager archlinux-keyring \
                $(have docker || have podman || echo docker.io)
            ;;
        fedora)
            sudo dnf install -y git rsync jq curl python3 pipx nodejs qemu-kvm qemu-img edk2-ovmf swtpm swtpm-tools \
                sshpass just zstd openssl clamav clamav-update pacman archlinux-keyring $(have docker || have podman || echo podman podman-docker)
            ;;
        arch)
            sudo pacman -S --needed --noconfirm git rsync jq curl python python-pipx nodejs qemu-desktop edk2-ovmf \
                swtpm sshpass just zstd openssl clamav $(have docker || have podman || echo docker)
            ;;
        *)
            fail "unsupported distribution ($PRETTY_NAME): install the packages listed at the top of this script yourself"
            return 0
            ;;
    esac
}

say "Host packages ($PRETTY_NAME)"
missing=()
for c in git rsync jq curl python3 pipx node just qemu-system-x86_64 qemu-img swtpm sshpass zstd openssl freshclam sigtool pacman; do have "$c" || missing+=("$c"); done
have docker || have podman || missing+=("docker-or-podman")
if (( ${#missing[@]} )); then
    if (( CHECK_ONLY )); then fail "missing: ${missing[*]}"; else say "Installing: ${missing[*]}"; install_packages; fi
else
    ok "all host tools present"
fi

# Docker group membership (Docker only; rootless Podman needs none)
if have docker && ! have podman && ! docker info >/dev/null 2>&1; then
    if (( CHECK_ONLY )); then fail "docker is installed but not usable by $USER"
    else
        sudo systemctl enable --now docker.service >/dev/null 2>&1 || true
        if ! id -nG "$USER" | tr ' ' '\n' | grep -qx docker; then
            sudo usermod -aG docker "$USER"
            warn "added $USER to the docker group: log out and in again (or run 'newgrp docker'), then re-run this script"
        fi
    fi
fi
if ! have docker && have podman; then
    warn "only Podman is installed: the build scripts call 'docker'; install podman-docker (Fedora) or alias docker=podman"
fi

# just: the distribution's package may be too old to read the Justfile (Ubuntu 24.04 ships 1.21)
mkdir -p "$HOME/.local/bin"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH"; warn "add \$HOME/.local/bin to the front of PATH for just, bun and mkosi";; esac
if have just && just --justfile "$ROOT/Justfile" --summary >/dev/null 2>&1; then ok "just $(just --version | awk '{print $2}')"
elif (( CHECK_ONLY )); then fail "just $(just --version 2>/dev/null | awk '{print $2}') cannot read the Justfile"
else
    "$ROOT/scripts/fetch-just.sh" "$HOME/.local/bin/just"
    hash -r
fi

# Node.js: the distribution's when it is new enough, else the pinned LTS (scripts/fetch-node.sh, sha256-checked)
node_major() { have node && node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if (( $(node_major) >= NODE_MIN_MAJOR )); then ok "node $(node --version)"
elif (( CHECK_ONLY )); then fail "node $(node --version 2>/dev/null || echo missing): Node.js ${NODE_MIN_MAJOR}+ is needed (bootstrap installs it)"
else
    "$ROOT/scripts/fetch-node.sh" "$HOME/.local"
    hash -r
    (( $(node_major) >= NODE_MIN_MAJOR )) && ok "node $(node --version)" || fail "node $(node --version 2>/dev/null) still first on PATH; put \$HOME/.local/bin before it"
fi

# OVMF firmware (path differs per distribution)
if compgen -G "/usr/share/OVMF/OVMF_CODE*.fd" >/dev/null || compgen -G "/usr/share/edk2/ovmf/OVMF_CODE*.fd" >/dev/null \
    || compgen -G "/usr/share/edk2/x64/OVMF_CODE*.fd" >/dev/null; then ok "OVMF firmware"; else warn "OVMF firmware not found (needed to boot the dev VM)"; fi

# Bun, pinned (scripts/fetch-bun.sh verifies the download)
if have bun; then ok "bun $(bun --version)"
elif (( CHECK_ONLY )); then fail "bun missing"
else
    "$ROOT/scripts/fetch-bun.sh" "$HOME/.local/bin/bun"
fi

# mkosi, pinned to the commit that built the current release
if have mkosi; then ok "mkosi $(mkosi --version | awk '{print $2}')"
elif (( CHECK_ONLY )); then fail "mkosi missing"
else
    pipx install "git+https://github.com/systemd/mkosi.git@${MKOSI_REF}"
    export PATH="$HOME/.local/bin:$PATH"
fi

# ── 2. machine checks ────────────────────────────────────────────────────────────────────────────────────────
say "Machine"
if [[ -c /dev/kvm && -r /dev/kvm && -w /dev/kvm ]]; then ok "KVM available"
elif [[ -c /dev/kvm ]]; then warn "/dev/kvm exists but $USER cannot use it: add yourself to the 'kvm' group"
else warn "no /dev/kvm: enable virtualization (VT-x/AMD-V) in firmware; the dev VM would be very slow"; fi
ram_gb=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1024 / 1024 ))
(( ram_gb >= MIN_RAM_GB )) && ok "${ram_gb} GB RAM" || warn "${ram_gb} GB RAM: ${MIN_RAM_GB} GB is the minimum, 16 GB recommended (Rust release builds and a VM)"

# ── 3. the checkout ──────────────────────────────────────────────────────────────────────────────────────────
say "Checkout"
if (( CHECK_ONLY )) && [[ ! -e .runtime ]]; then
    fail ".runtime missing (bootstrap creates it)"
elif (( CHECK_ONLY )); then
    :
elif [[ -n "${APPMAGE_RUNTIME_DIR:-}" ]]; then
    mkdir -p "$APPMAGE_RUNTIME_DIR"
    target="$(cd "$APPMAGE_RUNTIME_DIR" && pwd -P)"
    if [[ -L .runtime ]]; then
        [[ "$(readlink -f .runtime)" == "$target" ]] || fail ".runtime links to $(readlink -f .runtime), not \$APPMAGE_RUNTIME_DIR ($target); fix the link by hand"
    elif [[ -e .runtime ]]; then
        fail ".runtime is a folder but APPMAGE_RUNTIME_DIR is set; move its contents to $target and remove it, then re-run"
    else
        ln -s "$target" .runtime
    fi
else
    [[ -e .runtime ]] || mkdir .runtime
fi
[[ -d .runtime ]] || { echo "Bootstrap stopped: .runtime is not usable." >&2; exit 1; }
ok ".runtime -> $(readlink -f .runtime)"
free_gb=$(( $(df -Pk "$(readlink -f .runtime)" | awk 'NR==2 {print $4}') / 1024 / 1024 ))
(( free_gb >= MIN_FREE_GB )) && ok "${free_gb} GB free for build output" || warn "${free_gb} GB free under .runtime: a dev build needs about ${MIN_FREE_GB} GB (60 GB recommended); set APPMAGE_RUNTIME_DIR to a bigger disk"

# JavaScript dependencies the host-side checks and the build load, from the committed lockfiles
if have bun && (( ! CHECK_ONLY )); then
    for app in system-ui-server user-session-server; do
        dir="subsystems/web-runtime/apps/$app"
        [[ -d "$dir/node_modules" ]] && continue
        say "Installing $app dependencies (bun.lock)"
        bun install --cwd "$dir" --frozen-lockfile
    done
fi

# The pinned builder container (Rust shell, helpers): rebuilt only when its Dockerfile changes
if (( ! CHECK_ONLY )) && { have docker && docker info >/dev/null 2>&1; }; then
    say "Builder container"
    "$ROOT/scripts/ensure-shell-builder.sh"
fi

echo
if (( FAILURES )); then echo "Bootstrap finished with $FAILURES problem(s) and $WARNINGS warning(s) above."; exit 1; fi
(( WARNINGS )) && echo "Ready, with $WARNINGS warning(s) above. Next: just build-os dev" || echo "Ready. Next: just build-os dev"
