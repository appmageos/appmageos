#!/usr/bin/env bash
# Execute the release gate without starting an image build.
set -euo pipefail
gate=$(awk '
    /^if .*PROFILE.*release.*then$/ { block = $0 ORS; next }
    block { block = block $0 ORS }
    /^fi$/ {
        if (block ~ /check-agent-app-coverage/) printf "%s", block
        block = ""
    }
' scripts/build-os.sh)
[[ -n "$gate" ]]
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir"
PROFILE=release
node() {
    echo "$*" >> calls
    if [[ $invalid == yes ]]; then return 2; fi
    [[ "$*" == "scripts/check-agent-app-coverage.mjs --prebuild" ]] && return 1
    [[ "$*" == "scripts/check-agent-app-coverage.mjs --prebuild --report-only" ]] || return 3
}
for version in 0.3.0 0.3.1 0.2.3 0.3.0-alpha.1 0.3.1-rc.1 0.3.2 0.3.10 0.4.0 0.4.1; do
    echo "$version" > mkosi.version
    for invalid in no yes; do
        : > calls
        status=0
        eval "$gate" || status=$?
        [[ $(wc -l < calls) == 1 ]]
        case "$version/$invalid" in
            0.2.3/no|0.3.0/no|0.3.1/no|0.4.0/no) expected=0 ;;
            */yes) expected=2 ;;
            *) expected=1 ;;
        esac
        if [[ $status != "$expected" ]]; then
            echo "version=$version invalid=$invalid expected=$expected actual=$status" >&2
            exit 1
        fi
    done
done
