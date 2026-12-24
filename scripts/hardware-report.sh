#!/usr/bin/env bash
set -euo pipefail

json=false
[[ "${1:-}" == "--json" ]] && json=true
command_output() { command -v "$1" >/dev/null 2>&1 || return 0; ("$@" 2>&1 || true) 2>/dev/null; }

kernel="$(uname -r)"
renderer="$(command_output eglinfo -B | sed -n 's/^OpenGL core profile renderer: //p' | head -n1)"
vulkan="$(command_output vulkaninfo --summary | sed -n 's/^[[:space:]]*deviceName[[:space:]]*= //p' | head -n1)"
vaapi="$(command_output vainfo | sed -n 's/^.*Driver version: //p' | head -n1)"
missing_firmware="$(journalctl -b -k --no-pager 2>/dev/null | sed -n '/[Ff]ailed.*firmware\|firmware.*failed/p' | tail -n20 || true)"
failed_units="$(systemctl --failed --no-legend --plain 2>/dev/null | awk '{print $1}' || true)"
camera_count="$(find /dev -maxdepth 1 -name 'video*' 2>/dev/null | wc -l)"
printer_count="$(command_output lpstat -p | grep -c '^printer ' || true)"
# scanimage -L prints one "device `...' is a ..." line per real device (v4l:
# ones are webcams misidentified via the v4l backend, excluded here same as
# before), and a multi-line "No scanners were identified..." block (no such
# line at all) when there are none -- counting every non-"v4l:" line (the old
# approach) miscounted that block itself as N devices. Anchor on the actual
# device-line shape instead.
scanner_count="$(command_output scanimage -L | grep "^device \`" | grep -vc "v4l:" || true)"
# One line per connector: its GPU's driver, whether something is plugged in, and whether it is lit. A monitor
# that is "connected, enabled" is driven by the compositor: if it is black, the desktop draws nothing there.
displays="$(for connector in /sys/class/drm/card*-*; do
  [[ -e "$connector/status" ]] || continue
  name="${connector##*/}"
  driver="$(basename "$(readlink -f "/sys/class/drm/${name%%-*}/device/driver" 2>/dev/null)" 2>/dev/null || true)"
  printf '%s (%s): %s, %s\n' "$name" "${driver:-unknown}" "$(cat "$connector/status")" "$(cat "$connector/enabled" 2>/dev/null || echo unknown)"
done)"

if $json; then
  jq -n --arg kernel "$kernel" --arg renderer "${renderer:-Unavailable}" --arg vulkan "${vulkan:-Unavailable}" --arg vaapi "${vaapi:-Unavailable}" --arg displays "$displays" --arg missingFirmware "$missing_firmware" --arg failedUnits "$failed_units" --argjson cameras "$camera_count" --argjson printers "$printer_count" --argjson scanners "$scanner_count" '{kernel:$kernel,graphics:{openGL:$renderer,vulkan:$vulkan,vaapi:$vaapi},displays:($displays|split("\n")|map(select(length>0))),peripherals:{cameras:$cameras,printers:$printers,scanners:$scanners},missingFirmware:$missingFirmware,failedUnits:($failedUnits|split("\n")|map(select(length>0)))}'
else
  printf 'Kernel: %s\nOpenGL: %s\nVulkan: %s\nVA-API: %s\nCameras: %s\nPrinters: %s\nScanners: %s\n' "$kernel" "${renderer:-Unavailable}" "${vulkan:-Unavailable}" "${vaapi:-Unavailable}" "$camera_count" "$printer_count" "$scanner_count"
  [[ -z "$displays" ]] || printf 'Displays:\n%s\n' "$displays"
  [[ -z "$failed_units" ]] || printf 'Failed units:\n%s\n' "$failed_units"
  [[ -z "$missing_firmware" ]] || printf 'Firmware warnings:\n%s\n' "$missing_firmware"
fi
