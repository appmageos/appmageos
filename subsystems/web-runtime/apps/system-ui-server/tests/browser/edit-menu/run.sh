#!/usr/bin/env bash
# The right-click menu of every text field in WebKit, with the mouse, the keyboard and touch; exit code 1 on a failure.
# The WebKit and its folder are ../text-field-keys/run.sh's. Usage: run.sh [--root <another checkout>]
here="$(cd "$(dirname "$0")" && pwd)"
WEBKIT_CHECK="$here/check.mjs" exec "$here/../text-field-keys/run.sh" "$@"
