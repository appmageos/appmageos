#!/usr/bin/env bash
# Rust build output (each crate's `target/`) lives under the checkout's
# `.runtime`, never inside the crate folders, so a large build cache (25 GB or
# more) can sit on a separate disk by pointing `.runtime` at APPMAGE_RUNTIME_DIR.
#
#   <runtime>/cargo-target/<checkout-name>/<crate-path-slug>
#
# <runtime> is what the checkout's `.runtime` resolves to; see cargo_target_runtime_dir for worktrees. Each crate's `target` becomes an absolute
# symlink to its folder; container builds must bind-mount that folder at the
# same absolute path (cargo_target_mount_args) or the symlink dangles inside.
#
# Source this file; every function is idempotent. Never writes outside the
# crate's own `target` and <runtime>/cargo-target.

CARGO_TARGET_MIN_FREE_GB="${APPMAGE_CARGO_MIN_FREE_GB:-8}"
CARGO_TARGET_BUILDER_IMAGE="${APPMAGE_CARGO_BUILDER_IMAGE:-appmage-shell-builder}"

_cargo_target_log() { printf '    [cargo-target] %s\n' "$*" >&2; }

# Real runtime directory backing build state for <checkout>, always reached
# through the checkout's own `.runtime`. That is either a plain folder in the
# checkout (what ./scripts/bootstrap.sh creates) or a symlink to
# $APPMAGE_RUNTIME_DIR (for example a fast external disk). When `.runtime` is
# missing: a git worktree links to the main checkout's runtime, otherwise it is
# linked to $APPMAGE_RUNTIME_DIR when set, or created as a plain folder.
cargo_target_runtime_dir() {
    local checkout="$1" common main runtime=""
    if [[ ! -e "$checkout/.runtime" && ! -L "$checkout/.runtime" ]]; then
        common="$(git -C "$checkout" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
        main="${common%/.git}"
        if [[ -n "$common" && "$main" != "$common" && "$main" != "$checkout" && -d "$main/.runtime" ]]; then
            ln -s "$(readlink -f "$main/.runtime")" "$checkout/.runtime"
            _cargo_target_log "linked $checkout/.runtime -> $(readlink -f "$main/.runtime") (same runtime as $main)"
        elif [[ -n "${APPMAGE_RUNTIME_DIR:-}" ]]; then
            mkdir -p "$APPMAGE_RUNTIME_DIR"
            ln -s "$(readlink -f "$APPMAGE_RUNTIME_DIR")" "$checkout/.runtime"
            _cargo_target_log "linked $checkout/.runtime -> $APPMAGE_RUNTIME_DIR"
        else
            mkdir -p "$checkout/.runtime"
            _cargo_target_log "created $checkout/.runtime (plain folder; set APPMAGE_RUNTIME_DIR to keep build output elsewhere)"
        fi
    fi
    runtime="$(readlink -f "$checkout/.runtime")"
    if [[ -z "$runtime" || ! -d "$runtime" ]]; then
        _cargo_target_log "ERROR: $checkout/.runtime is dangling (points to a missing folder); mount that disk or re-run ./scripts/bootstrap.sh."
        return 1
    fi
    printf '%s\n' "$runtime"
}

# <runtime>/cargo-target (all checkouts).
cargo_target_base() {
    local runtime
    runtime="$(cargo_target_runtime_dir "$1")" || return 1
    printf '%s/cargo-target\n' "$runtime"
}

# <runtime>/cargo-target/<checkout-name>. The name is the checkout's directory
# name (AppMageOS, AppMageOS-syncp1, ...); a second checkout with the same
# directory name elsewhere gets a path-hash suffix. The owning path is
# recorded in .checkout-path.
cargo_target_checkout_root() {
    local checkout base name root recorded
    checkout="$(cd "$1" && pwd -P)"
    base="$(cargo_target_base "$checkout")" || return 1
    name="$(basename "$checkout")"
    root="$base/$name"
    recorded="$(cat "$root/.checkout-path" 2>/dev/null || true)"
    if [[ -n "$recorded" && "$recorded" != "$checkout" ]]; then
        root="$base/$name-$(printf '%s' "$checkout" | sha256sum | cut -c1-8)"
    fi
    mkdir -p "$root"
    [[ -f "$root/.checkout-path" ]] || printf '%s\n' "$checkout" > "$root/.checkout-path"
    printf '%s\n' "$root"
}

# Output folder for one crate (relative path inside the checkout).
cargo_target_dir() {
    local checkout="$1" crate="${2%/}"
    local root
    root="$(cargo_target_checkout_root "$checkout")" || return 1
    printf '%s/%s\n' "$root" "${crate//\//-}"
}

# Tracked crate roots of a checkout (workspace members are covered by their
# workspace root's target).
cargo_target_crates() {
    local checkout="$1" manifest dir parent
    # Mesh acceptance shares an explicit --target-dir above both workspaces.
    if [[ -f "$checkout/subsystems/mesh/meshd/Cargo.toml" && ! -f "$checkout/subsystems/mesh/Cargo.toml" ]]; then
        printf '%s\n' subsystems/mesh
    fi
    git -C "$checkout" ls-files -- '*Cargo.toml' 'Cargo.toml' | while read -r manifest; do
        dir="$(dirname "$manifest")"
        parent="$dir"
        while [[ "$parent" != "." && "$parent" != "/" ]]; do
            parent="$(dirname "$parent")"
            [[ -f "$checkout/$parent/Cargo.toml" ]] && continue 2
        done
        printf '%s\n' "$dir"
    done
}

# Docker -v arguments that make the symlink targets resolve in a container.
cargo_target_mount_args() {
    local base
    base="$(cargo_target_base "$1")" || return 1
    mkdir -p "$base"
    printf -- '-v %s:%s\n' "$base" "$base"
}

_cargo_target_busy() {
    local lock
    for lock in "$1"/*/.cargo-lock; do
        [[ -e "$lock" ]] || continue
        flock -n "$lock" true 2>/dev/null || return 0
    done
    return 1
}

# Make <checkout>/<crate>/target a symlink to its dev-data folder, moving an
# existing real target/ there first (root-owned leftovers from older
# container builds are moved by the builder container as root, never sudo).
cargo_target_link() {
    local checkout crate link dest current need avail uid gid
    checkout="$(cd "$1" && pwd -P)"
    crate="${2%/}"
    link="$checkout/$crate/target"
    dest="$(cargo_target_dir "$checkout" "$crate")" || return 1

    if [[ -L "$link" ]]; then
        current="$(readlink "$link")"
        [[ "$current" == "$dest" ]] && { mkdir -p "$dest"; return 0; }
        _cargo_target_log "$crate: target pointed at $current; repointing to $dest"
        mkdir -p "$dest"
        ln -sfn "$dest" "$link"
        return 0
    fi

    if [[ -e "$link" && ! -d "$link" ]]; then
        _cargo_target_log "$crate: $link is not a directory or symlink; leaving it alone"
        return 1
    fi

    mkdir -p "$dest"
    if [[ -d "$link" ]]; then
        if [[ -n "$(ls -A "$dest")" ]]; then
            _cargo_target_log "$crate: both $link and $dest hold files; resolve by hand (delete one), refusing to merge"
            return 1
        fi
        if _cargo_target_busy "$link"; then
            _cargo_target_log "$crate: a cargo build holds $link; not moving it now (rerun later)"
            return 0
        fi
        need="$(du -sk "$link" 2>/dev/null | cut -f1)"
        avail="$(df -Pk "$dest" | awk 'NR==2 {print $4}')"
        if (( need + CARGO_TARGET_MIN_FREE_GB * 1024 * 1024 > avail )); then
            _cargo_target_log "$crate: moving $((need / 1024)) MB would leave less than ${CARGO_TARGET_MIN_FREE_GB} GB free on $dest; refusing"
            return 1
        fi
        _cargo_target_log "$crate: moving $((need / 1024)) MB of build output to $dest"
        if [[ -n "$(find "$link" ! -user "$(id -u)" -print -quit 2>/dev/null)" ]]; then
            uid="$(id -u)"; gid="$(id -g)"
            docker run --rm -u 0 -v "$checkout/$crate:$checkout/$crate" -v "$dest:$dest" \
                "$CARGO_TARGET_BUILDER_IMAGE" sh -c \
                'cp -a "$1/." "$2/" && chown -R "$3" "$2" && rm -rf "$1"' \
                sh "$link" "$dest" "$uid:$gid" || { _cargo_target_log "$crate: move failed; $link left in place"; return 1; }
        else
            cp -a "$link/." "$dest/" && rm -rf "$link" || { _cargo_target_log "$crate: move failed; $link left in place"; return 1; }
        fi
    fi
    ln -sfn "$dest" "$link"
}

# Link every tracked crate. Extra args are crate paths to skip.
cargo_target_link_all() {
    local checkout="$1" crate skip rc=0
    shift
    while read -r crate; do
        for skip in "$@"; do [[ "${skip%/}" == "$crate" ]] && continue 2; done
        cargo_target_link "$checkout" "$crate" || rc=1
    done < <(cargo_target_crates "$checkout")
    return "$rc"
}

# Refuse to build when the build-output disk has less than the minimum free.
cargo_target_guard() {
    local base avail_kb
    base="$(cargo_target_base "$1")" || return 1
    mkdir -p "$base"
    avail_kb="$(df -Pk "$base" | awk 'NR==2 {print $4}')"
    (( avail_kb >= CARGO_TARGET_MIN_FREE_GB * 1024 * 1024 )) && return 0
    {
        echo "Build refused: only $((avail_kb / 1024 / 1024)) GB free on the build-output disk ($base),"
        echo "below the ${CARGO_TARGET_MIN_FREE_GB} GB minimum (APPMAGE_CARGO_MIN_FREE_GB; a full build disk has"
        echo "dropped a USB SSD off the bus before). Disposable things to clean:"
        echo "  - cargo output of checkouts you no longer use (each is rebuilt on demand):"
        du -sh "$base"/*/ 2>/dev/null | sed 's/^/      /'
        echo "  - mkosi package caches (re-downloaded on the next image build):"
        du -sh "$(dirname "$base")"/mkosi.cache* 2>/dev/null | sed 's/^/      /'
        echo "Never delete release images or anything else on that disk to make room."
    } >&2
    return 1
}
