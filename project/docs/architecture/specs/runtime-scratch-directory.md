---
title: The .runtime Scratch Directory
description: Every disposable/regenerable build or dev-tooling artifact lives under .runtime -- one relocatable root, never a second hardcoded path.
guide: architecture
version: 0.1.0
last_updated: 2026-09-12
maturity: preview
---

# The `.runtime` Scratch Directory

`.runtime/` (and `dist/`, for published build output) is the **only** place
any AppMageOS script writes disposable, regenerable, or scratch data. On
this dev machine both are symlinks onto a dedicated external drive; on a
clean checkout, or after the source is released and someone else builds it,
they're just plain directories under the repo. Either way, nothing in the
codebase should care or notice the difference.

## Why this document exists

`APPMAGE_VM_DISK_DIR` (installer target / boot-overlay qcow2 disks) defaulted
to `/opt-data/AppMageOS/vm-disks` in `run-vm.sh`, `cold-boot-vm.sh`,
`make-upgrade-golden.sh`, `upgrade-e2e-boot-clone.sh`, and
`installer-e2e.sh` — a second, independently hardcoded absolute path,
carved out on this machine's *internal* disk before `.runtime`/`dist` were
symlinked onto an external drive specifically to keep heavy build/VM I/O
off the internal one. Nobody updated this default when that migration
happened, so every VM disk overlay (several GB each, many per e2e run) had
been silently writing to the internal disk the whole time — the exact wear
and space pressure the migration was meant to prevent, undetected because
both paths "worked."

This is the same failure shape as
[OSPortal URL Resolution](osportal-url-resolution.md)'s incident: **a
location with more than one place it can be defined will eventually have
those places disagree, and nothing will tell you.**

## The rule

1. **Every disposable/regenerable artifact — build caches, VM disk overlays,
   golden images, packaged CoW layers, test fixtures, downloaded tool
   binaries, anything a script would recreate without a second thought if
   it vanished — goes under `.runtime/`** (or `dist/` for the specific case
   of published, publish-pipeline-facing build output). Never a second
   hardcoded absolute path, even one that happens to be equivalent today
   (`/opt-data/...`, `/mnt/...`, a literal `$HOME/...`).
2. **A script needing this location resolves it once, relative to its own
   root** — `"$ROOT_DIR/.runtime/<subdir>"` (or `IT_ROOT_DIR` in the
   installer-e2e harness), where `ROOT_DIR` is already computed from
   `${BASH_SOURCE[0]}`. An env var (`APPMAGE_VM_DISK_DIR`, etc.) may
   override it for one-off use, but the *default* must always be
   `.runtime`-relative, never an independently chosen absolute path.
3. **`.runtime` and `dist` may be plain directories or symlinks — the
   codebase never assumes which.** On this dev machine they're symlinked to
   an external drive purely so the internal disk isn't hammered by build
   I/O; after the source is released, whoever builds it may point `.runtime`
   anywhere that suits their own machine (a separate volume, a tmpfs for
   CI, or just leave it as a plain directory) by relinking or recreating it
   — zero code changes required, because nothing hardcodes a second path
   that has to be kept in sync.
4. **Signing material is the one sanctioned exception**, and it's a read
   path, not scratch/build output: `APPMAGE_KEYS_DIR` defaults to the
   sibling `../keys` directory (never committed, never regenerable — losing
   it is not "rebuild it," it's "the signing identity is gone"). That's a
   deliberate, documented, narrow carve-out, not a precedent for anything
   else to default outside `.runtime`/`dist`.

## Checking for a recurrence

```bash
grep -rnE '"?/(opt-data|mnt)/' scripts/*.sh scripts/lib/*.sh
```
Every hit should be a comment/doc-string explaining historical context, not
a live default. A live default matching this pattern is this bug recurring.
