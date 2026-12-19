#!/usr/bin/env bash
# Put every crate's target/ of this checkout under .runtime and report
# sizes. See scripts/lib/cargo-target.sh.
# Usage: just cargo-targets [--check] [--skip <crate-path>]...
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
source "$root/scripts/lib/cargo-target.sh"

check=0
skips=()
while (( $# )); do
    case "$1" in
        --check) check=1 ;;
        --skip) skips+=("${2:?--skip needs a crate path}"); shift ;;
        -h|--help) sed -n '2,4p' "${BASH_SOURCE[0]}" | sed 's/^# //'; exit 0 ;;
        *) echo "Unknown argument: $1" >&2; exit 2 ;;
    esac
    shift
done

cargo_target_runtime_dir "$root" >/dev/null
rc=0
if (( ! check )); then
    cargo_target_link_all "$root" "${skips[@]}" || rc=1
fi

printf '%-45s %-8s %s\n' CRATE SIZE STATE
while read -r crate; do
    link="$root/$crate/target"
    dest="$(cargo_target_dir "$root" "$crate")"
    skipped=0
    for skip in "${skips[@]}"; do [[ "${skip%/}" == "$crate" ]] && skipped=1; done
    if [[ -L "$link" && "$(readlink "$link")" == "$dest" ]]; then
        state="linked"; size="$(du -sh "$dest" 2>/dev/null | cut -f1)"
    elif [[ -d "$link" ]]; then
        state="IN SOURCE TREE"; size="$(du -sh "$link" 2>/dev/null | cut -f1)"
        if (( skipped )); then state="$state (skipped)"; else rc=1; fi
    elif [[ -L "$link" ]]; then
        state="LINKED ELSEWHERE ($(readlink "$link"))"; size="-"; rc=1
    else
        state="not built"; size="-"
    fi
    printf '%-45s %-8s %s\n' "$crate" "${size:-0}" "$state"
done < <(cargo_target_crates "$root")
printf '\nBuild output root: %s\n' "$(cargo_target_checkout_root "$root")"
df -h "$(cargo_target_base "$root")" | sed -n '2p' | awk '{print "Free on build-output disk: " $4 " of " $2}'
exit "$rc"
