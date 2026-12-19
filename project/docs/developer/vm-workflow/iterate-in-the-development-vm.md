---
title: Iterate in the Development VM
description: Fast edit, sync, inspect, and reset workflows for the AppMageOS QEMU development VM.
guide: developer
version: 0.2.0
last_updated: 2026-08-20
maturity: preview
---

# Iterate in the Development VM

Start the VM with `just instance create --name default --type vm && just instance start --name default`. Pass `--installer`/`--headless`/`--image-kind` to `create`; use `--mouse`/`--grab`/`--display` on `run-vm.sh` directly only when a test needs a different input/display path than the instance-tooling default.

Image inputs are Git-declared. A change to an already tracked file is visible
to a development build immediately, but a new source file must first be
declared with `git add <path>`. Ignored files never enter an image. The build
refuses to run while any non-ignored untracked file exists instead of silently
omitting a required file. Release is stricter: every declared change must be
committed and the worktree and index must be clean.

## Fast feedback loop

```bash
just sync --app-only
just sync
just sync-restart-session
just screenshot desktop-check
```

App-only sync is for client, backend service, and RPC changes. Full sync also
rebuilds the native shell, updates the writable development root, materializes
AppMage-owned configuration from `/usr/share/factory/etc`, and restarts guest
services. If an optional subsystem extension is active, the command handles
its temporary unmerge and refresh automatically. Files outside the sync
allowlist must be added to `scripts/sync-all.sh`; ad-hoc guest copies are not a
supported source path.

Full sync preserves an already authenticated desktop: it restarts the native
desktop-shell unit after deployment without stopping greetd and destroying the
PAM/logind session. Use `just sync-restart-session` when the change itself
affects the greeter, login shell, compositor startup, or session handoff and an
intentional logout/re-entry is part of the test. `--restart-session` cannot be
combined with app-only or no-restart modes.

For a named VM, pin every operation instead of relying on the mutable active
device, for example:

```bash
APPMAGE_DEVICE_NAME=browser-work \
QGA_SOCKET_PATH=/tmp/qemu-ga-browser-work.sock \
just sync
```

`/etc` behaves like normal Linux configuration in development. Machine-owned
files such as hostname, locale, timezone, and account databases persist.
AppMage-owned files such as its PAM service are edited in the repository and
deployed with `just sync`, using the same materializer as release and live.

## Guest inspection

```bash
just run --instance default -- "systemctl --failed"
just run --instance default -- "journalctl -u user-session-server@1000 -n 100 --no-pager"
just run --instance default -- "ls -lh /run/appmage/sessions/1000"
```

Use `just pull-config` only when guest-side configuration changes should become host source.

## Reset installer state

`just dev-reset-to-live` removes prior provisioning markers and non-baseline test users, then reboots into the live/installer baseline. It is intentionally destructive to the disposable guest test state; do not use it on a machine containing needed data.
