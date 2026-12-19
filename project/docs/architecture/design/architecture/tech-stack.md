---
title: Technical Preview Stack
description: Repository-verified platform, image, desktop, application, subsystem, and development technologies used by AppMageOS.
status: active
author: architecture-team
date: 2026-08-13
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# AppMageOS Technical Preview Stack

This page records the current repository implementation. Future choices remain in their subsystem design documents and are not listed as shipped technology here.

## Image and base system

- Arch Linux images assembled with mkosi and systemd-repart definitions.
- systemd-boot and unified-kernel-image-oriented boot flow.
- Installed/live images target a disk-backed read-only EROFS root; the development profile uses writable ext4.
- `systemd-sysext` supplies optional host extensions. Machines manages [Android and Wine Boxes](../../specs/linux-boxes.md).
- `/etc` is writable in every mode, backed by `/var`, and converges AppMage-owned paths from `/usr/share/factory/etc` before host boot.
- `systemd-homed` manages persistent user profiles. systemd services own boot and session lifecycle.

## Graphics and desktop

- Wayfire is the Wayland compositor; UWSM integrates graphical sessions with `systemd --user`.
- The native shell is Rust with GTK4, WebKitGTK 6.0, and gtk4-layer-shell.
- Desktop, panel, launcher, overlays, greeter, lock screen, and built-in apps render through AppBuilder-backed web components in WebKitGTK surfaces.
- PipeWire/WirePlumber provide audio/video plumbing. XWayland is a VM-profile compatibility dependency, not part of the core desktop architecture.

## Per-user web runtime

- `user-session-server` has gateway and session processes built with Bun.
- The session transport is a length-prefixed JSON protocol over `/run/appmage/sessions/<uid>/transport.sock` with a required `gateway:open` identity preface.
- AppBuilder services and RPCs provide configuration, registry, file, system, and desktop capabilities.
- `os-cfg rpc` and `os-cfg ui` expose direct diagnostics and semantic UI automation.

The runtime still serves local WebKit surfaces on loopback port 7070. What was retired is the old monolithic `os-backend` and `/run/ai-os/api.sock` contract; authenticated RPC/event traffic now belongs to the per-user session transport.

## Applications and optional runtimes

- Built-in apps share the system UI server, common application shell, and file/resource services.
- Flatpak is present for external desktop applications.
- Podman and related OCI tooling are currently included in the base package set while the final subsystem boundary is still being refined.
- Waydroid and Wine are optional capability integrations. The development image has validated x86_64 Android APK and per-user Wine workflows; that is narrower than universal Android/Windows compatibility.
- `rclone`, Ollama/vLLM, a dedicated PDF viewer, and a dedicated video player remain roadmap capabilities unless a later validated image changes their status.

## Build and validation

- `just` is the supported workflow surface.
- Native shell builds/tests use the cached `appmage-shell-builder` container.
- QEMU/KVM development images support live synchronization and guest inspection without repeated OS rebuilds.
- OSPortal is a sibling AppBuilder application that publishes this documentation and manages enrollment, fleet, Supernet, and remote-session flows.
