#!/usr/bin/env bash
# The baresip module's media rules, checked in the pinned shell builder (AGENTS.md §8): the C
# harness for every mode, then the module itself compiled with -Werror. Nothing is written to
# .runtime: the module build goes to the container's /tmp (scripts/build-voip-module.sh makes the
# real one).
set -euo pipefail
workspace_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
"$workspace_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker run --rm --user root -e "APPMAGE_VOIP_MODULE_COMPILE=${APPMAGE_VOIP_MODULE_COMPILE:-1}" -v "$workspace_dir:/workspace:ro" -w /workspace appmage-shell-builder sh -lc '
  set -e
  cc -std=c11 -O2 -Wall -Wextra -Werror scripts/test/voip-module/media_harness.c -o /tmp/media_harness
  /tmp/media_harness
  if [ "${APPMAGE_VOIP_MODULE_COMPILE:-1}" = 1 ]; then
    mkdir -p /tmp/pacman-no-hooks
    (pacman -Sy --noconfirm --needed --hookdir /tmp/pacman-no-hooks baresip >/dev/null 2>&1 || pkg-config --exists libbaresip libre)
    cc -std=c11 -O2 -fPIC -Wall -Wextra -Werror $(pkg-config --cflags libbaresip libre) -shared subsystems/web-runtime/voip-module/appmage_voip.c -o /tmp/appmage_voip.so $(pkg-config --libs libbaresip libre)
    echo "module compiles (-Werror)"
  fi
'
