#!/usr/bin/env bash
# Runs inside mkosi while it makes the boot image (mkosi.initrd.conf): of noto-fonts it keeps only what the start texts are written in.
# Without these files Plymouth draws empty boxes for Arabic, Hindi and Tamil (Adwaita Sans has only Latin, Greek and Cyrillic).
# scripts/check-start-texts.py reads the list below.
set -euo pipefail
keep=(
    NotoSansArabic-Regular.ttf
    NotoSansDevanagari-Regular.ttf
    NotoSansTamil-Regular.ttf
)
fonts="$BUILDROOT/usr/share/fonts/noto"
for font in "${keep[@]}"; do
    [[ -s "$fonts/$font" ]] || { echo "keep-boot-fonts: $font is missing from noto-fonts" >&2; exit 1; }
done
names=()
for font in "${keep[@]}"; do names+=(! -name "$font"); done
find "$fonts" -type f "${names[@]}" -delete
