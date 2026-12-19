#!/usr/bin/env bash
# Compares browser engines page by page on real hardware: graphics memory, pictures on the screen, load, speed.
# Usage: just engine-survey --instance <name> [--engines installed,arch-2.54.5-1,chromium] [--pages <regex>] [--sites] [--runs 1]
#        just engine-survey --instance <name> --fill 70 [--pages 'hog-.*']   (how fast pages take graphics memory; each is ended at 70 % of the limit)
#        just engine-survey add-engine --instance <name> <arch version, e.g. 2.54.5-1> [<package>-<version> for a missing library ...]
#        just engine-survey add-engine --instance <name> --own <folder of a finished build under .runtime/webkit>   (our own build, not installed)
#        just engine-survey report <result.jsonl ...>
#        just engine-survey remove --instance <name>      (removes everything this tool put on the instance)
# Engines: installed, arch-<version>, own-<version>, each also with -msaa0 or -msaa8 and -release (patch 0018 switched on); chromium (must already be there; comparison only).
# Pages that try to take all graphics memory run only when asked for: --pages 'hog-.*'. They can stop the desktop for a while.
# Needs a signed-in, unlocked session on an AMD machine. It opens windows for about 40 s per page and engine: nobody can use
# the machine meanwhile. It installs no package and leaves the installed engine alone. Results: .runtime/engine-survey/<instance>/.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"; cd "$root"; work=/var/lib/engine-survey; runtime="$root/.runtime/engine-survey"
usage() { sed -n '3,11p' "$0" >&2; exit 2; }
action=run; case "${1:-}" in add-engine|report|remove) action="$1"; shift ;; esac
if [[ "$action" == report ]]; then [[ $# -gt 0 ]] || usage; exec python3 -B scripts/perf/engine-survey-report.py "$@"; fi
instance=""; engines="installed,chromium"; pages="(?!hog-).*"; runs=1; sites=""; fill=""; own=""; rest=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;; --engines) engines="$2"; shift 2 ;; --pages) pages="$2"; shift 2 ;;
    --runs) runs="$2"; shift 2 ;; --sites) sites=--sites; shift ;; --fill) fill="$2"; shift 2 ;; --own) own="$2"; shift 2 ;; --*) echo "engine-survey: unknown option $1" >&2; exit 2 ;; *) rest+=("$1"); shift ;;
  esac
done
[[ -n "$instance" ]] || usage
[[ -z "$fill" || ( "$fill" =~ ^[0-9]+$ && "$fill" -ge 20 && "$fill" -le 80 ) ]] || { echo "engine-survey: --fill takes 20 to 80 (percent)" >&2; exit 2; }
[[ -z "$fill" || "$pages" != "(?!hog-).*" ]] || pages="hog-.*"
on() { just run --instance "$instance" -- "$@"; }
put() { just write --instance "$instance" "$1" "$2" >/dev/null; }
if [[ "$action" == remove ]]; then
  on "systemctl stop engine-survey 2>/dev/null; rm -rf /var/lib/engine-survey; rmdir /sys/kernel/tracing/instances/engine-survey 2>/dev/null; test ! -e /var/lib/engine-survey && echo removed"; exit
fi
on "mkdir -p $work/engines $work/packages && chmod 755 $work $work/engines"
if [[ "$action" == add-engine && -n "$own" ]]; then
  # only packages whose checksums match the build's own list
  (cd "$own" && sha256sum --quiet -c SHA256SUMS) || { echo "engine-survey: the packages in $own don't match their checksums" >&2; exit 1; }
  packages=("$own"/webkitgtk-6.0-*.pkg.tar.zst); [[ ${#packages[@]} == 1 && -s "${packages[0]}" ]] || { echo "engine-survey: $own holds no single engine package" >&2; exit 1; }
  version="$(basename "${packages[0]}" -x86_64.pkg.tar.zst)"; version="${version#webkitgtk-6.0-}"; dir="$work/engines/own-$version"
  for p in "${packages[0]}" "$own"/libsoup3-*.pkg.tar.zst "$own"/appmage-librice-*.pkg.tar.zst; do
    f="$(basename "$p")"; to="$dir/extra"; [[ "$f" != webkitgtk-* ]] || to="$dir"; put "$work/packages/$f" "$(realpath "$p")"
    on "echo '$(sha256sum < "$p" | cut -d' ' -f1)  $work/packages/$f' | sha256sum --quiet -c - && mkdir -p $to && tar --zstd -xf $work/packages/$f -C $to usr/lib && chmod -R a+rX $work/engines"
  done
  on "LD_LIBRARY_PATH=$dir/usr/lib:$dir/extra/usr/lib ldd -r $dir/usr/lib/libwebkitgtk-6.0.so.4 2>&1 | grep -E 'not found|undefined' | head -5 | grep . && { echo 'engine-survey: not usable here' >&2; exit 1; }; echo 'own-$version is ready'"; exit
fi
if [[ "$action" == add-engine ]]; then
  version="${rest[0]:-}"; [[ "$version" =~ ^[0-9.]+-[0-9]+$ ]] || usage
  fetch() { # <package> <version> <folder>: a signed package from Arch's archive
    local f="$1-$2-x86_64.pkg.tar.zst" s; mkdir -p "$runtime/packages"
    for s in "" .sig; do
      [[ -s "$runtime/packages/$f$s" ]] || { curl -sfL -o "$runtime/packages/part" "https://archive.archlinux.org/packages/${1:0:1}/$1/$f$s" && mv "$runtime/packages/part" "$runtime/packages/$f$s"; } || { echo "engine-survey: Arch's archive has no $f$s" >&2; exit 1; }
      put "$work/packages/$f$s" "$runtime/packages/$f$s"
    done
    on "pacman-key --verify $work/packages/$f.sig >/dev/null 2>&1 || { echo 'engine-survey: the signature of $f is not valid here' >&2; exit 1; }; mkdir -p $3 && tar --zstd -xf $work/packages/$f -C $3 usr/lib && chmod -R a+rX $work/engines"
  }
  dir="$work/engines/arch-$version"; fetch webkitgtk-6.0 "$version" "$dir"
  for lib in "${rest[@]:1}"; do [[ "$lib" =~ ^(.+)-([^-]+-[0-9]+)$ ]] || usage; fetch "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "$dir/extra"; done
  on "LD_LIBRARY_PATH=$dir/usr/lib:$dir/extra/usr/lib ldd -r $dir/usr/lib/libwebkitgtk-6.0.so.4 2>&1 | grep -E 'not found|undefined' | head -5 | grep . && { echo 'engine-survey: not usable yet; name the packages with these libraries as well' >&2; exit 1; }; echo 'arch-$version is ready'"; exit
fi
mkdir -p "$runtime/$instance"
[[ -s "$runtime/video.webm" ]] || ffmpeg -loglevel error -threads 2 -f lavfi -i testsrc2=size=1920x1080:rate=30:duration=4 -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -b:v 4M -threads 2 "$runtime/video.webm"
for f in engine-survey-guest.py engine_survey_pages.py; do put "$work/$f" "scripts/perf/$f"; done; put "$work/video.webm" "$runtime/video.webm"
name="$(date +%Y%m%d-%H%M%S).jsonl"
cat > "$runtime/start.sh" <<G
set -euo pipefail
if systemctl is-active --quiet engine-survey; then echo "engine-survey: one is already running here" >&2; exit 1; fi
uid=\$(loginctl list-sessions --no-legend | awk '\$2 >= 1000 {print \$2; exit}'); [ -n "\$uid" ] || { echo "engine-survey: nobody is signed in" >&2; exit 1; }
systemctl reset-failed engine-survey 2>/dev/null || true
systemd-run --quiet --unit=engine-survey -p StandardOutput=file:$work/log -p StandardError=inherit python3 -B $work/engine-survey-guest.py --uid "\$uid" --engines $(printf %q "$engines") --pages $(printf %q "$pages") $sites ${fill:+--fill $fill} --runs $(printf %q "$runs") --out $work/$name
G
put "$work/start.sh" "$runtime/start.sh"; on "bash $work/start.sh"
until state="$(on "for i in \$(seq 60); do systemctl is-active --quiet engine-survey || { echo ended; exit; }; sleep 5; done; echo going" 2>/dev/null | tail -1)"; [[ "$state" == ended ]]; do sleep 2; done
just pull --instance "$instance" "$work/$name" "$runtime/$instance" >/dev/null || true
on "tail -1 $work/log | grep -q 'engine-survey complete'" || { echo "engine-survey: it ended early:" >&2; on "tail -12 $work/log | cut -c1-400" >&2; [[ -s "$runtime/$instance/$name" ]] && echo "what it had: $runtime/$instance/$name" >&2; exit 1; }
if [[ -n "$fill" ]]; then cat "$runtime/$instance/$name"; else python3 -B scripts/perf/engine-survey-report.py "$runtime/$instance/$name"; fi; echo "$runtime/$instance/$name"
