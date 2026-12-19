#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  echo 'Usage: just test-desktop-live <instance> <uid> [discovery|overlays|power-preview|view-<main|power|wifi|bluetooth|language|pro-account>]'
  echo 'Discovery is read-only. Overlays opens/dismisses owned test surfaces only. Requires a coordinator reservation.'
  exit 0
fi
if [[ $# -lt 2 || $# -gt 3 || ! "$2" =~ ^[0-9]+$ || ! "${3:-discovery}" =~ ^(discovery|overlays|power-preview|view-(main|power|wifi|bluetooth|language|pro-account))$ ]]; then
  echo 'Usage: just test-desktop-live <instance> <uid> [discovery|overlays|power-preview]' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-desktop-live.mjs scripts/test/desktop-live-contract.mjs
just run --instance "$1" -- bun /tmp/appmage-desktop-live.mjs "$2" "${3:-discovery}"
