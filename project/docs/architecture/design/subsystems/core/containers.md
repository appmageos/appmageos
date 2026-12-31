---
title: Container Runtime
description: Specifications for daemonless container execution using Podman.
status: implemented
author: architecture-team
date: 2026-08-10
guide: architecture
version: 0.1.0
last_updated: 2026-08-16
maturity: concept
---

# Container Runtime

In alignment with our "Systemd Absolutism" philosophy, Docker Engine is absent
from the core OS. Every Technical Preview image includes rootless Podman, the
`podman-docker` CLI compatibility layer, Compose support, and `fuse-overlayfs`.
Containers are the supported general-purpose workload layer for the otherwise
immutable, deliberately minimal host. The historical `dev-container` profile
remains as a compatible image name but no longer changes package composition.

## 1. The Runtime: Podman
*   **Daemonless:** Podman uses a fork-exec model. When a container stops, no background process continues to consume RAM.
*   **Rootless by Default:** Containers run under user namespaces, providing a massive security advantage for the immutable OS.
*   **Docker-compatible UX:** `docker` invokes Podman through the packaged
    compatibility layer. Tools requiring the Docker API can use the rootless
    socket at `$XDG_RUNTIME_DIR/podman/podman.sock`; the socket must never be
    exposed over TCP.
*   **Persistent identity mapping:** Every account gets a subordinate UID and
    GID range in `/etc/subuid` and `/etc/subgid`, allocated by
    `appmage-userctl` at account-creation time (and for the built-in `appmage`
    live-mode account, by `ensure-default-homed-user`). These are ordinary
    files in the writable `/etc` backing directory and are classified as
    machine-owned, so factory materialization never replaces their allocated
    ranges.
*   **Rootless storage lives outside the home directory on purpose:** Podman's
    default rootless storage path (`~/.local/share/containers/storage`) sits
    inside the `systemd-homed`-managed home, which `homed` mounts with the
    `idmapped` option. Podman's own user-namespace UID/GID remapping for
    container-layer ownership composes badly with that mount-level idmap and
    overflows during layer unpacking (`lchown: value too large for defined
    data type`), independent of storage driver (`overlay` and `vfs` both
    fail identically). Every account's storage is instead pointed at
    `/var/lib/appmage/containers/<username>` — a plain, non-idmapped
    directory — via `~/.config/containers/storage.conf`. That config can't
    reliably be written at account-creation time (`appmage-userctl`'s own
    attempt at it is gated on the home directory already being active, which
    it usually isn't yet — `homectl create` leaves a fresh account in
    `inactive` state until first login), so it's bootstrapped idempotently
    from `OSDesktopInitService`'s first-session init instead, where the home
    is guaranteed to be active. The storage directory itself is still
    created and `chown`'d unconditionally by `appmage-userctl`.

## 2. Systemd Quadlets
Podman is treated as a native extension of the init system via **Quadlets**.
*   Instead of writing `docker-compose.yml` files or relying on `podman generate systemd` workarounds, system administrators and apps drop declarative `.container` or `.pod` files into `/etc/containers/systemd/`.
*   `systemd` automatically parses these files at boot and generates native service units. 
*   **Benefits:** Containers natively respect `systemctl start/stop` commands, integrate perfectly with `journald` for logging, and follow proper boot sequencing (`After=network-online.target`).

The Docker-compatible API is on for each person and starts at its first use;
login shells have `DOCKER_HOST` set. Root's stays off. What it allows and who
reaches it: [the container interface](../../../specs/ssh-keys-and-container-interface.md).

The compatibility layer does not implement Docker Engine-only facilities such
as Swarm or daemon plugins.
