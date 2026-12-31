#!/usr/bin/env bash
# TASK-686: measure echo cancellation in a PipeWire + WirePlumber lab of the image's versions.
# Usage: just voice-aec-lab [--on-demand | --ducking | --wake <clips>] [<git-ref>]
#   --wake       the real wake word server against the lab speaker: its own sound must not wake it,
#                a person still must. <clips> holds phrase/*.wav (the wake phrase, many voices) and
#                talk/*.wav (other speech). Needs a release build of wakeword-server and `just tflite-c`;
#                APPMAGE_WAKE_BIN names another server build to compare.
#   --ducking    measure voice attenuation and restoration on the lab speaker
#   --on-demand  check instead that playback never needs a microphone and that no microphone
#                runs unless something records (exits 1 when a check fails)
#   no argument  the working tree's 60-echo-cancel.conf, voice playback to the default sink
#   <git-ref>    that commit's config and its voice playback target (echo-cancel-sink before TASK-686)
# Prints, per scenario and capture path, how loud the played sound is against the user's voice.
set -euo pipefail
cd "$(dirname "$0")/../.."
CONF=mkosi.extra/etc/pipewire/pipewire.conf.d/60-echo-cancel.conf
WP=mkosi.extra/usr/share/wireplumber
IMAGE=appmage-voice-aec-lab2
TEST=measure
if [ "${1:-}" = "--ducking" ]; then TEST=ducking; shift; fi
if [ "${1:-}" = "--on-demand" ]; then TEST=on_demand; shift; fi
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mounts=()
if [ "${1:-}" = "--wake" ]; then
  TEST=wake; clips=$(readlink -f "$2"); shift 2
  bin=${APPMAGE_WAKE_BIN:-subsystems/web-runtime/wakeword-server/target/release/appmage-wakeword-server}
  mkdir "$tmp/bin"
  cp "$(readlink -f "$bin")" "$tmp/bin/appmage-wakeword-server"
  cp "$(readlink -f .runtime/tflite-c/libtensorflowlite_c.so)" "$tmp/bin/"
  cp -r mkosi.extra/usr/share/appmage/models "$tmp/bin/models"
  mounts=(-v "$clips:/clips:ro" -v "$tmp/bin:/wake:ro" -v "$tmp/bin/models:/usr/share/appmage/models:ro")
fi
if [ $# -ge 1 ]; then
  git show "$1:$CONF" > "$tmp/aec.conf"
  mkdir "$tmp/wireplumber"; git archive "$1" "$WP" | tar -x -C "$tmp/wireplumber" --strip-components=4
  if git show "$1:subsystems/web-runtime/apps/system-ui-server/src/server/core/voice/PipeWireVoiceSession.js" | grep -q '"echo-cancel-sink"'; then
    voice_target=echo-cancel-sink
  else
    voice_target=default
  fi
else
  cp "$CONF" "$tmp/aec.conf"; cp -r "$WP" "$tmp/wireplumber"; voice_target=default
fi
cp scripts/test/voice-aec-lab/{10-lab-devices.conf,run.sh,measure.py,on_demand.py,wake.py} "$tmp/"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  scripts/ensure-shell-builder.sh >/dev/null
  echo "==> building $IMAGE (the shell builder plus WirePlumber and the WebRTC canceller)" >&2
  cid=$(docker run -d appmage-shell-builder sh -c 'pacman -S --noconfirm --needed wireplumber pipewire-audio pipewire-pulse libpulse procps-ng sox >/tmp/pacman.log 2>&1')
  docker wait "$cid" >/dev/null && docker commit "$cid" "$IMAGE" >/dev/null && docker rm "$cid" >/dev/null
fi
echo "==> config: ${1:-working tree}; voice playback: $voice_target" >&2
docker run --rm ${mounts[@]+"${mounts[@]}"} -v "$tmp:/lab:ro" "$IMAGE" sh /lab/run.sh "$TEST" "$voice_target" 2>/dev/null
