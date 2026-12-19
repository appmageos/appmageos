---
title: Immutable Base System Protection
description: Read-only EROFS root filesystem and system extension integrity.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# Immutable Base System Protection

Read-only EROFS root filesystem and system extension integrity.



## Immutable Root Protection

The root filesystem (`/`) is mounted read-only directly from disk-backed EROFS storage. Malware or unauthorized processes cannot tamper with core system binaries, libraries, or systemd units.

