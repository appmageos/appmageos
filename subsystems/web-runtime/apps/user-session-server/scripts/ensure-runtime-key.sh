#!/usr/bin/env bash
set -euo pipefail

key_dir=/var/lib/appmage/secrets
install -d -m 0700 -o root -g root "$key_dir"
if [[ ! -s "$key_dir/session-capability.key" ]]; then
  umask 077
  head -c 32 /dev/urandom > "$key_dir/session-capability.key"
fi
chown root:root "$key_dir/session-capability.key"
chmod 0600 "$key_dir/session-capability.key"

# Per-boot greeter secret (audit U2). Only root (the gateway) and the
# greeter account can read it; the gateway refuses greeter token minting
# without it. Lives on tmpfs, so every boot gets a fresh one. The directory is
# this unit's RuntimeDirectory (preserved), so a restart keeps the secret the
# running greeter already holds.
secret_dir=/run/appmage-greeter-token
secret="$secret_dir/secret"
install -d -m 0750 -o root -g root "$secret_dir"
if [[ ! -s "$secret" ]]; then
  umask 077
  tmp="$(mktemp "$secret_dir/.secret.XXXXXX")"
  od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$tmp"
  mv -f "$tmp" "$secret"
fi
if getent group greeter >/dev/null; then
  chgrp greeter "$secret_dir" "$secret"
  chmod 0750 "$secret_dir"
  chmod 0640 "$secret"
else
  # No greeter account: the secret stays root-only and greeter minting
  # fails closed, which is the correct outcome on such an image.
  chmod 0600 "$secret"
fi
