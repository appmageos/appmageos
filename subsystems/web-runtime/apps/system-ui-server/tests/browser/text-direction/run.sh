#!/usr/bin/env bash
# The order of texts on screen in a right-to-left interface, measured in WebKit; exit code 1 on a failure.
# The WebKit and its folder are ../text-field-keys/run.sh's. Usage: run.sh [--root <another checkout>]
here="$(cd "$(dirname "$0")" && pwd)"
WEBKIT_CHECK="$here/check.mjs" exec "$here/../text-field-keys/run.sh" "$@"
