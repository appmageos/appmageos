#!/usr/bin/env bash
# Synthetic film for the loading/caching harness: TAKES takes of LEN s, each as a 540p and a 1080p proxy (bitrate
# capped near what screen-recording proxies weigh), its own sound, a music bed, and EDITED re-made takes (revision 2).
set -euo pipefail
WORK="${WORK:-${TMPDIR:-/tmp}/studio-preview-loading}"
TAKES="${TAKES:-30}"; LEN="${LEN:-10}"; EDITED="${EDITED:-3}"
mkdir -p "$WORK/media"
mk() { # name hue size bitrate
  local out="$WORK/media/$1.mp4"
  [ -s "$out" ] || ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc2=size=$3:rate=30:duration=$LEN" \
    -vf "hue=h=$2,drawtext=text='$1 %{pts\:hms} %{n}':fontsize=h/12:fontcolor=white:x=40:y=40:box=1:boxcolor=black@0.5" \
    -c:v libx264 -preset veryfast -b:v "$4" -maxrate "$4" -bufsize "$4" -g 15 -pix_fmt yuv420p -movflags +faststart "$out"
}
for i in $(seq 0 $((TAKES - 1))); do
  mk "take$i-540" $((i * 37 % 360)) 960x540 1200k
  mk "take$i-1080" $((i * 37 % 360)) 1920x1080 4000k
  [ -s "$WORK/media/take$i.m4a" ] || ffmpeg -hide_banner -loglevel error -y -f lavfi -i "sine=frequency=$((200 + i * 20)):duration=$LEN" -c:a aac -b:a 96k "$WORK/media/take$i.m4a"
done
for i in $(seq 0 $((EDITED - 1))); do
  mk "edit$i-540" $(((i * 37 + 180) % 360)) 960x540 1200k
  mk "edit$i-1080" $(((i * 37 + 180) % 360)) 1920x1080 4000k
done
[ -s "$WORK/media/bed.m4a" ] || ffmpeg -hide_banner -loglevel error -y -f lavfi -i "sine=frequency=110:duration=$((TAKES * LEN))" -c:a aac -b:a 96k "$WORK/media/bed.m4a"
du -sh "$WORK/media"
