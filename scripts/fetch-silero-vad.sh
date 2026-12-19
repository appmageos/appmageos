#!/usr/bin/env bash
set -euo pipefail

# Fetches the Silero VAD onnx model that local-speech-server's STT mode needs to segment
# incoming audio into utterances before handing each one to the offline Moonshine recognizer
# (project/docs/architecture/specs/local-ai-engine-architecture.md §3 -- sherpa-onnx only exposes
# Moonshine as an offline/batch model, so real "streaming" is VAD-segmented + fast offline decode,
# see LocalAiOrchestrator._execCommandFor's header comment).
#
# Bundled with the OS image like the wakeword model, not download-managed through the AI model
# catalog: VAD is shared low-level infra used by exactly one fixed model, not a user-selectable
# "model" with quality tiers. Mirrors fetch-bun.sh / fetch-llama-server.sh's pinned-checksum
# pattern. Real, stable k2-fsa release URL (not download.cache-metadata to a scraped mirror) --
# confirmed against the official sherpa-onnx docs, downloaded and checksummed 2026-09-13.

readonly RELEASE_URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx"
readonly PINNED_SHA256="9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"
readonly OUTPUT_DIR="${1:?usage: fetch-silero-vad.sh <output-dir>}"

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly CACHE_DIR="$ROOT_DIR/.runtime/cache/silero-vad"
readonly CACHED_FILE="$CACHE_DIR/silero_vad.onnx"

mkdir -p "$CACHE_DIR" "$OUTPUT_DIR"
[[ -f "$CACHED_FILE" ]] || curl --fail --location --output "$CACHED_FILE" "$RELEASE_URL"

actual="$(sha256sum "$CACHED_FILE" | awk '{ print $1 }')"
[[ "$actual" == "$PINNED_SHA256" ]] || { echo "silero_vad.onnx checksum mismatch (expected $PINNED_SHA256, got $actual)." >&2; exit 1; }

cp "$CACHED_FILE" "$OUTPUT_DIR/silero_vad.onnx"
