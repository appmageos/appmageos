#!/usr/bin/env bash
# TASK-686: measure echo cancellation in a PipeWire + WirePlumber lab of the image's versions.
# Usage: just voice-aec-lab [<git-ref>]
#   no argument  the working tree's 60-echo-cancel.conf, voice playback to the default sink
#   <git-ref>    that commit's config and its voice playback target (echo-cancel-sink before TASK-686)
# Prints, per scenario and capture path, how loud the played sound is against the user's voice.
set -euo pipefail
cd "$(dirname "$0")/../.."
CONF=mkosi.extra/etc/pipewire/pipewire.conf.d/60-echo-cancel.conf
IMAGE=appmage-voice-aec-lab
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
if [ $# -ge 1 ]; then
  git show "$1:$CONF" > "$tmp/aec.conf"
  if git show "$1:subsystems/web-runtime/apps/system-ui-server/src/server/core/voice/PipeWireVoiceSession.js" | grep -q '"echo-cancel-sink"'; then
    voice_target=echo-cancel-sink
  else
    voice_target=default
  fi
else
  cp "$CONF" "$tmp/aec.conf"; voice_target=default
fi
cp scripts/test/voice-aec-lab/{10-lab-devices.conf,run.sh,measure.py} "$tmp/"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  scripts/ensure-shell-builder.sh >/dev/null
  echo "==> building $IMAGE (the shell builder plus WirePlumber and the WebRTC canceller)" >&2
  cid=$(docker run -d appmage-shell-builder sh -c 'pacman -S --noconfirm --needed wireplumber pipewire-audio sox >/tmp/pacman.log 2>&1')
  docker wait "$cid" >/dev/null && docker commit "$cid" "$IMAGE" >/dev/null && docker rm "$cid" >/dev/null
fi
echo "==> config: ${1:-working tree}; voice playback: $voice_target" >&2
docker run --rm -v "$tmp:/lab:ro" "$IMAGE" sh /lab/run.sh "$voice_target" 2>/dev/null
