#!/usr/bin/env bash
set -euo pipefail

# Fetches llama.cpp's prebuilt llama-server (+ its bundled .so deps) for the local-ai-engine
# (project/docs/architecture/specs/local-ai-engine-architecture.md). Mirrors fetch-bun.sh's
# pinned-version + checksum-verified + cached-download pattern.
#
# Vulkan build chosen deliberately: it's the vendor-neutral GPU offload path (AMD/Intel/NVIDIA
# all expose a Vulkan ICD without needing a vendor SDK installed) the spec's runtime section
# settled on, and CPU inference still works identically on this same binary when no GPU is
# present or offload isn't engaged.
#
# b12864 (2026-11-30, from b10930): verified on the build host with our exact flags
# (LocalAiOrchestrator): loaded Qwen3-0.6B-Q4_K_M.gguf, served /health and answered a real
# /v1/chat/completions request; with --embeddings, nomic-embed-text-v1.5 returned 768-dim
# vectors. Same archive name and layout; RUNPATH=$ORIGIN, so the bundled libraries resolve
# without LD_LIBRARY_PATH. Not yet re-verified on GPU (Vulkan) hardware.
#
# The pinned checksum matches the asset digest GitHub publishes for the release.
# llama.cpp's real releases are b#### builds; ignore its "v1.x" tags (an empty
# nightly-tag release), and pick the newest b#### release.

readonly BUILD="${LLAMA_CPP_BUILD:-b12864}"
readonly OUTPUT_DIR="${1:?usage: fetch-llama-server.sh <output-dir>}"
readonly ARCHIVE_NAME="llama-$BUILD-bin-ubuntu-vulkan-x64.tar.gz"
readonly RELEASE_URL="https://github.com/ggml-org/llama.cpp/releases/download/$BUILD/$ARCHIVE_NAME"
readonly PINNED_SHA256="6a683ced94f085a81f85fbf323addf0a8bedef02fab8b965ed72db91a4a2e944"

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly CACHE_DIR="$ROOT_DIR/.runtime/cache/llama-cpp-$BUILD"
readonly ARCHIVE="$CACHE_DIR/$ARCHIVE_NAME"

mkdir -p "$CACHE_DIR" "$OUTPUT_DIR"
[[ -f "$ARCHIVE" ]] || curl --fail --location --output "$ARCHIVE" "$RELEASE_URL"

actual="$(sha256sum "$ARCHIVE" | awk '{ print $1 }')"
[[ "$actual" == "$PINNED_SHA256" ]] || { echo "llama.cpp archive checksum mismatch (expected $PINNED_SHA256, got $actual)." >&2; exit 1; }

tar xzf "$ARCHIVE" -C "$OUTPUT_DIR" --strip-components=1
chmod 0755 "$OUTPUT_DIR/llama-server"
# --version writes to stderr, not stdout (confirmed live) -- redirect before piping, or grep
# sees nothing and this "succeeds" at verifying a binary that never actually ran.
# It also prints "build 10930" (no leading 'b'), unlike the release tag/archive name ("b10930").
"$OUTPUT_DIR/llama-server" --version 2>&1 | grep -Fq "build ${BUILD#b}"
