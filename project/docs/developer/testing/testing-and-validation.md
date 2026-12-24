---
title: Testing and Validation
description: Choose proportional static, unit, integration, VM, and visual checks for AppMageOS changes.
guide: developer
version: 0.3.0
last_updated: 2026-12-19
maturity: preview
---

# Testing and Validation

Validation should match the boundary changed. Syntax checks alone do not establish that a Wayland surface, systemd unit, or cross-process transport works in the guest.

Every change: run `just test-all` before a pull request. It is the one entry point CI runs
(`.github/workflows/check.yml`): documentation checks, `just agent-catalogue --check`, the
private-names check, every test in `tests/` and `scripts/` and every app's own suite. A new test
file there runs by itself; one that can't run on every computer is listed with its reason in
`scripts/run-loose-tests.mjs`. It needs only Node.js and Bun and finishes in a few
minutes; Terminal's suite also needs `just pty-helper build` and Studio's needs `ffmpeg`.

| Change | Minimum useful validation |
|---|---|
| Documentation | `just check-docs`, publish, representative route checks |
| System UI client/service | package checks/tests, app-only sync, semantic UI readiness |
| Per-user gateway/session | `just test-os-core`, focused package tests, guest socket/RPC check |
| Native Rust shell | builder-container `cargo test`, full sync, guest logs and surface check |
| mkosi/systemd image content | relevant static checks and a development-VM boot test |
| Subsystem manifest | `just check-subsystems` and focused subsystem build |

Use `scripts/check-os.sh` and the development VM for empirical validation. Do not rebuild an image merely to test a change that `just sync` can safely apply.

For visual surfaces, verify at more than one output size and inspect hover, active, focus, keyboard, touch-target, overflow, and reduced-motion behavior. Capture evidence through `just screenshot` or the automated screenshot workflow when documentation assets are affected.
