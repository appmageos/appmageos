#!/usr/bin/env bash
set -euo pipefail
# One key per development workspace, for signing extensions that only its own development images
# accept. Makes <dir>/dev.key (private, never in an image) and <dir>/public/dev.pem once.
dir="${1:?usage: $0 <dir>}"
[[ -s "$dir/dev.key" && -s "$dir/public/dev.pem" ]] && exit 0
install -d -m 0700 "$dir"; install -d "$dir/public"
(umask 077; openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -pkeyopt ec_param_enc:named_curve -out "$dir/dev.key" 2>/dev/null)
openssl pkey -in "$dir/dev.key" -pubout -out "$dir/public/dev.pem"
