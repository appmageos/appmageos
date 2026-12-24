#!/usr/bin/env bash
# ensure-session-secret <uid>: the account's session secret of this boot (gateway/CallerIdentity.js).
# Only the account and the gateway read it. A usable one is kept; a cut-off or empty one is replaced.
set -euo pipefail

uid="${1:?uid}"
[[ "$uid" =~ ^[1-9][0-9]{0,9}$ ]] || exit 0
dir="${APPMAGE_SESSION_SECRETS:-/run/appmage/session-secrets}"
group="${APPMAGE_GATEWAY_GROUP:-user-session-gateway}"
install -d -m 0711 "$dir"
file="$dir/$uid"
if [[ ! -f "$file" || -L "$file" || "$(tr -d '\n' < "$file" | wc -c)" -lt 32 ]]; then
  umask 077
  fresh="$(mktemp "$dir/.$uid.XXXXXX")"
  od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$fresh"
  mv -f "$fresh" "$file"
fi
chown "$uid:$group" "$file"
chmod 0640 "$file"
