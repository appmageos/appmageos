#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source mkosi.custom-packages/webkitgtk-6.0/recipe.sh
case ${1:---estimate} in
  --admit|--check-admission)
    [[ $# == 1 ]] || exit 2
    if [[ $1 == --admit ]]; then action=admit; else action=check; fi
    exec python3 scripts/just/webkit-admission.py "$action"
    ;;
  --configure) exec bash scripts/test/webkit-bootstrap.sh ;;
  --estimate)
    printf '%s\n' "webkitgtk-6.0 $version.4 $flags" '16 vCPU, 250 GB data, 4 hours maximum and 2700 seconds for saving the cache, together below USD 2.60 compute at the current price. No build started.'
    ;;
  --prepare)
    prepare_webkit "$2" "$3"
    ;;
  --stage-inputs)
    stage_inputs "$2"
    ;;
  --build)
    out=${2:?Supply a new output directory}
    mkdir "$out"
    tmp=$(mktemp -d)
    curl -fsSL "https://gitlab.archlinux.org/archlinux/packaging/packages/webkitgtk-6.0/-/raw/$version/PKGBUILD" -o "$tmp/upstream"
    bash "$0" --prepare "$tmp/upstream" "$tmp/PKGBUILD"
    stage_inputs "$tmp"
    docker build --iidfile "$out/image-id" "$tmp"
    docker run --rm --network none "$(cat "$out/image-id")" >"$out/result.tar"
    tar -xf "$out/result.tar" -C "$out"
    (cd "$out" && sha256sum -c SHA256SUMS)
    ;;
  --observe|--clean-root|--inspect-root|--spot|--status|--wind-up|--clean-up|--resume) exec bash scripts/just/webkit-spot.sh "$@" ;;
  *) echo 'Use --estimate, --build NEW_DIRECTORY or --spot' >&2; exit 2 ;;
esac
