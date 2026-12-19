#!/usr/bin/env bash
# Never a blank frame (UI spec §6.10): play a cut-heavy plan from a cold cache with the HEAD engine ("old") and the
# working-tree engine ("new"), sampling the presented frame every 100 ms. Prints one JSON line per engine.
# Needs ffmpeg, Chrome, and PLAYWRIGHT_CORE / SHARP pointing at local installs.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export WORK="${WORK:-${TMPDIR:-/tmp}/studio-blank-frames}"
mkdir -p "$WORK/media" "$WORK/old"
for i in 0 1 2 3 4 5; do
  [ -s "$WORK/media/take$i.mp4" ] || ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc2=size=960x540:rate=30:duration=24" \
    -vf "hue=h=$((i*60)),drawtext=text='take $i %{pts\:hms}':fontsize=48:fontcolor=white:x=40:y=40:box=1:boxcolor=black@0.4" \
    -c:v libx264 -preset veryfast -crf 14 -g 15 -pix_fmt yuv420p -movflags +faststart "$WORK/media/take$i.mp4"
done
git -C "$here" show "${BASE:-HEAD}:./../../../src/client/preview/PreviewEngine.js" > "$WORK/old/PreviewEngine.js"
port="${PORT:-47833}"
RATE="${RATE:-1}" LATENCY="${LATENCY:-400}" PORT="$port" node "$here/serve.mjs" & server=$!
trap 'kill $server' EXIT
sleep 2
node "$here/run.mjs" old "http://127.0.0.1:$port" && echo "unexpected: the old engine showed no blank frame" >&2 || true
node "$here/run.mjs" new "http://127.0.0.1:$port"
