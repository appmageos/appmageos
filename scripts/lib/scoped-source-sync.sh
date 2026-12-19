#!/usr/bin/env bash
# Copy a source subtree without requiring rg or letting transports consume its list.
sync_source_directory() (
  set -euo pipefail
  local source_base="$1" directory="$2" guest_base="$3" instance="$4"
  [[ -d "$source_base/$directory" ]] || { echo "Missing scoped source directory: $directory" >&2; exit 1; }
  local listing source relative
  listing="$(mktemp /tmp/appmage-sync-files.XXXXXX)"
  trap 'rm -f -- "$listing"' EXIT
  # Materialize successfully before the first remote write. pipefail catches
  # enumeration errors instead of silently deploying a partial directory.
  find "$source_base/$directory" -type f -print0 | sort -z > "$listing"
  while IFS= read -r -d '' source; do
    relative="${source#"$source_base/"}"
    just run --instance "$instance" -- mkdir -p "$(dirname "$guest_base/$relative")" < /dev/null
    just write --instance "$instance" "$guest_base/$relative" "$source" < /dev/null
  done < "$listing"
)
