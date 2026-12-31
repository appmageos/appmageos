#!/bin/bash
# One command from nothing to a measured "Hey AppMage" model.
# usage: scripts/wakeword-training/run.sh <big-folder> [old-model.tflite to measure beside it]
# Needs Docker or Podman (ENGINE=podman) and about 60 GB in <big-folder>. CPUS is the number of
# processors used (default 3; Docker also enforces it).
set -euo pipefail
R="$(cd "$(dirname "$0")" && pwd)"
B="$(mkdir -p "$1" && cd "$1" && pwd)"
CPUS="${CPUS:-3}"
mkdir -p "$B/data" "$B/work"
[ -z "${2:-}" ] || cp "$2" "$B/work/old.tflite"
E="${ENGINE:-docker}"
if [ "$E" = docker ]; then
    LIMITS=(--cpus "$CPUS" --cpu-shares 256 --user "$(id -u):$(id -g)")
else
    LIMITS=(--userns=keep-id) # rootless Podman: files stay ours
fi
"$E" build -t appmage-wakeword-train "$R"
if [ ! -e "$B/work/done/musan" ]; then
    "$R/fetch_ranges.sh" https://openslr.trmal.net/resources/17/musan.tar.gz "$B/data/musan.tar.gz"
    echo "86d1061c7e15b5c9e906777685c519701df51bfde3001e1070dcc9ffac955ee1  $B/data/musan.tar.gz" | sha256sum -c
fi
"$R/fetch.sh" "$B/data" "$R/sources.tsv"
"$R/fetch.sh" "$B/data" "$R/eval-voices.tsv"
# No network and no home folder from here on: the generator checkpoint is a pickle.
"$E" run --rm --name "${NAME:-appmage-wakeword-train}" --network none "${LIMITS[@]}" \
    -e JOBS="$CPUS" -e MPLCONFIGDIR=/tmp -v "$R:/recipe:ro" -v "$B/data:/data" -v "$B/work:/work" \
    appmage-wakeword-train nice -n 10 bash /recipe/stages.sh
