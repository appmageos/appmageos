---
title: Build Images and Subsystems
description: Supported build entry points for development images, release images, native shell binaries, and subsystem extensions.
guide: developer
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# Build Images and Subsystems

`just` is the public build interface. The recipes call the repository scripts that assemble the correct profiles and dynamic assets.

## Image profiles

```bash
just build-os dev
just dist installed
just dist live
```

The development profile uses a writable ext4 root for fast iteration. Installed and live deliverables use the immutable image design. Never infer one profile's runtime behavior from another without checking its mkosi profile and repart definitions.

## Native shell

Compile and test the GTK4/WebKitGTK shell in the cached builder image:

```bash
docker run --rm -v "$PWD:/workspace" -w /workspace/subsystems/web-runtime/shell appmage-shell-builder cargo build --release
docker run --rm -v "$PWD:/workspace" -w /workspace/subsystems/web-runtime/shell appmage-shell-builder cargo test
```

Do not copy changing binaries into `mkosi.extra/`. Image assembly compiles them through `scripts/build-os.sh`; installer/session setup belongs in `scripts/install-user-session-server.sh`.

## Subsystem checks

```bash
just check-subsystems
```

Android and Wine use [Boxes](../../architecture/specs/linux-boxes.md). The base image includes the Android host integration. Guest images and the Wine runtime are prepared on demand.

Keep scripts idempotent and preserve target/build caches unless stale artifacts are the issue being investigated.
