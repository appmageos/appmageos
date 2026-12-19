---
title: Var Partition Sizing
description: Why the /var partition's minimum size is 30G, and how to keep the number honest as subsystems/runtimes change.
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# Var Partition Sizing

`/var` (via `mkosi.profiles/{dev,release}/mkosi.repart/20-var.conf`) is where
subsystems, Flatpak apps and their runtimes, OCI containers, and other
installed content actually live (`/var/lib/appmage`). It was `SizeMinBytes=8G`
in both profiles; live testing on 2026-08-14 hit real, repeated disk
exhaustion at that size — including a case that failed with the same class
of confusing mid-operation crash this repo has been actively working to turn
into clear, fast preflight errors. For 0.3 use the [Box provider preflight](linux-boxes.md) for the
selected runtime and operation. The retired extensions below measured a
different storage layout. They cannot predict first-use or update space.

## Historical baseline before Boxes

| Component | Measured footprint |
|---|---|
| Android extension (historical measurement before Boxes) | ~3 GB *(not re-verified since 2026-08-14)* |
| Windows extension (historical measurement before Boxes) | ~1.4 GB *(not re-verified since 2026-08-14)* |
| Flatpak app data (measured 2026-08-15 from a handful of curated apps, not the full catalog) | ~9 GB |
| OCI container images (measured 2026-08-15 from a handful of curated containers, not the full catalog) | ~1.4 GB |
| Floor for everything else (user data, other apps, logs, CLI tool installs) | 3 GB |
| **Total** | **~17.8 GB** |

`SizeMinBytes=12G` (set 2026-08-14) proved too tight again once the curated
App Center catalog grew from ~5 apps total to 103 Flatpak + 31 OCI + 30 CLI
entries — the 2026-08-15 bump to `SizeMinBytes=30G` rounds the new measured
total up with real headroom, on the same "leave a buffer, don't just barely
fit" principle as before. **The Android/Windows rows above were not
re-measured for this bump** — only the Flatpak/OCI side was, since that's
what the disk exhaustion that prompted this update was hitting. Re-verify
those two before trusting this table as complete. For 0.3, use the [Boxes capacity checks](linux-boxes.md) for runtime admission.

This is a `GrowFileSystem=yes` **minimum**, not a cap: on a real disk with
more room, the partition grows to use it. It only binds on a
disk/VM sized at or near this floor — which is exactly the scenario that
caused both the 2026-08-14 and 2026-08-15 disk-exhaustion incidents (a dev
VM's disk is typically created at or near this floor, unlike real installed
hardware).

## Keeping this honest

This number is a snapshot, not a formula — it'll drift the same way
`APPMAGEOS_SUBSYSTEM_ARTIFACT_ROOT` and the OSPortal URL resolution drifted
before being caught (see
[Release Engineering](release-engineering.md) and
[OSPortal URL Resolution](osportal-url-resolution.md) for those incidents).
If any of the following change, re-measure and update both
`mkosi.profiles/dev/mkosi.repart/20-var.conf` and
`mkosi.profiles/release/mkosi.repart/20-var.conf` together — they must never
diverge, since dev-mode testing is supposed to be representative of release
sizing:

- A new subsystem is added, or an existing one's image size changes
  materially (e.g. a LineageOS/Waydroid version bump).
- The set of Flatpak runtimes considered "common baseline" changes.
- `Storage` in
  [System Requirements](../../user/getting-started/system-requirements.md)
  needs updating in lockstep — it's derived from this same baseline plus the
  root partition and ESP, not sized independently.
