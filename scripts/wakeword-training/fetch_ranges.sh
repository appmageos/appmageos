#!/bin/sh
# Resumes one large download over several connections. usage: fetch_ranges.sh <url> <file> [connections]
set -eu
url="$1"; out="$2"; n="${3:-4}"
total=$(curl -fsSLI --retry 8 --retry-all-errors "$url" | tr -d '\r' | awk 'tolower($1)=="content-length:"{v=$2} END{print v}')
[ -n "$total" ] || { echo "no size for $url" >&2; exit 1; }
have=0; [ ! -f "$out" ] || have=$(stat -c %s "$out")
[ "$have" -ge "$total" ] && exit 0
step=$(( (total - have + n - 1) / n )); i=0
while [ $i -lt "$n" ]; do
    from=$((have + i * step)); to=$((from + step - 1)); [ $to -lt "$total" ] || to=$((total - 1))
    # verified-by: run.sh checks the SHA-256 of the finished file before anything reads it
    ( tries=0; part="$out.$i"; : > "$part"
      while [ "$(stat -c %s "$part")" -lt $((to - from + 1)) ]; do
          curl -fsSL --speed-time 60 --speed-limit 1000 -r "$((from + $(stat -c %s "$part")))-$to" "$url" >> "$part" || true
          tries=$((tries + 1)); [ $tries -lt 200 ] || exit 1
      done ) &
    eval "p$i=$!"; i=$((i + 1))
done
i=0; while [ $i -lt "$n" ]; do eval "wait \$p$i"; i=$((i + 1)); done
i=0; while [ $i -lt "$n" ]; do cat "$out.$i" >> "$out"; rm "$out.$i"; i=$((i + 1)); done
[ "$(stat -c %s "$out")" -eq "$total" ]
