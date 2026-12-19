---
title: Repository Layout
description: Why the repo root is shaped the way it is, what belongs at each level, and why AppMageOS is Apache-2.0.
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# Repository Layout

This repo defines and assembles an OS image with [mkosi](https://github.com/systemd/mkosi),
not a single application — the root layout follows mkosi's own convention,
not a generic `src/`-and-`tests/` application layout. Reorganizing around
the latter would make the repo *less* recognizable to anyone familiar with
mkosi, not more; the mkosi-specific directories below are exactly what
mkosi itself expects to find at the root of a project it's building.

## Root-level mkosi configuration

- `mkosi.conf` — base package list and image-wide settings, shared across every profile.
- `mkosi.repart/` — partition layout (ESP, root, `/var`) via `systemd-repart`.
- `mkosi.extra/` — a filesystem tree overlaid directly onto the built image (systemd units, default configs, compositor config for Wayfire, etc.).
- `mkosi.profiles/{dev,release,vm,hardware,...}/` — per-profile overrides (dev gets a writable ext4 root for fast sync/iteration; release gets the real immutable EROFS root; `vm`/`hardware`/`vmware`/`virtualbox`/`hyperv` add guest-specific packages).
- `mkosi.pacman/`, `mkosi.initrd.conf`, `mkosi.initrd.include/`, `mkosi.postinst` — pacman/keyring config, initrd composition, and post-install hooks.
- `mkosi.version` — the current version string mkosi reads directly.

This is universal to mkosi, not Arch-specific: mkosi builds images from
Debian, Ubuntu, Fedora, and openSUSE too, by changing `Distribution=` and
the package list. A Debian-based mkosi project would have the same
top-level shape, with an apt-flavored counterpart to `mkosi.pacman/`
instead. Arch was chosen for AppMageOS specifically (rolling release,
minimal base, current packages), not because mkosi requires it.

## Where the actual application code lives

The equivalent of `src/`/`tests/` exists, just scoped per-component rather
than flattened to the repo root, because there are multiple genuinely
separate software components living inside one OS-image repo:

- `subsystems/web-runtime/apps/system-ui-server/` — the desktop shell, App Center, and default OS web apps (`src/`, `tests/`, client/server split).
- `subsystems/web-runtime/apps/user-session-server/` — the per-user session gateway (`src/`, `tests/`).
- `subsystems/web-runtime/apps/machines/src/server/services/machines/boxes/` — per-user [Box providers](linux-boxes.md). The privileged Android helper is in `mkosi.extra/usr/lib/appmage/`.
- `tests/` (repo root) — cross-cutting integration tests that span subsystems, not owned by any single one.

## Everything else

- `scripts/` — build, sync, and device-management tooling, driven through the `Justfile` (run `just` with no arguments for the full recipe list).
- `project/` — documentation source (`docs/`), task tracking (`tasks/`), milestones, and workflows (`workflows/` — processes that must be followed exactly, not improvised; see Workflow System).
- `dist/` — a symlink to compiled image output living outside the repo; never committed.
- `.github/workflows/` — CI. Deliberately lightweight: full image builds need real hardware/KVM and aren't run there. It validates static config and the test suites that don't require a booted OS image.

## License

AppMageOS is licensed under **Apache License 2.0**. This mirrors the choice
Android/AOSP made for the same reason: a permissive license with an
explicit patent grant and patent-retaliation clause, so integrators can
build on top (including proprietary layers) without copyleft obligations,
while still giving the project real patent protection that a bare MIT
license doesn't provide. OSPortal (the companion fleet-management/build
backend this OS enrolls with) is closed-source and unaffected by this
choice — the same open-core split AOSP uses relative to Google's own
closed backend services.
