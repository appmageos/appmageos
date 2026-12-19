#!/usr/bin/env bash
set -euo pipefail
exec bash "$(dirname "$0")/../tools/custom-builds/qemu/recipe.sh" "$@"
