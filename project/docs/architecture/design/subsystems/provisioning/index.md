---
title: Provisioning & Fleet Management
description: Specifications for zero-package installs, automated provisioning, and fleet policies.
status: active
author: architecture-team
date: 2026-06-14
guide: architecture
version: 0.1.0
last_updated: 2026-06-14
maturity: preview
---

# Provisioning & Fleet Management

AppMageOS replaces traditional manual package installation with declarative, policy-driven fleet management, treating laptops, desktops, and VMs as identical nodes.

## 1. Live and zero-package installation
*   **Usable live system:** The removable image boots the normal AppMageOS desktop. Installation is an optional web-first core application, not the only usable boot path.
*   **Process:** Installing on bare metal involves no traditional host package manager (`pacman`, `apt`).
*   **The installer:** A privileged installer service executes an authorized plan that writes systemd-boot, immutable root images, Btrfs `/var`, homed identity, and selected subsystem extensions.
*   **Targets:** Erase-disk and portable/same-device development flows exist. Alongside-Windows partition planning is explicitly deferred in the detailed installer contract.
*   **Installed boot:** A device boots the installed OS by default after installation while retaining an explicit live/recovery boot entry.

The detailed contract is defined in [Live System, Installer, and Automated Provisioning](installation-and-cloud-init.md).

## 2. Policy-driven configuration
*   **Enrollment:** Automated installation exchanges a short code for a signed, expiring, device-scoped provisioning document. The code is not a persistent secret.
*   **Offline provisioning:** The same signed document may be imported from removable media.
*   **Capabilities:** Policy provisions homed users, storage, network bootstrap, update channels, subsystem selection, repositories, remote management, and cloud mounts without bypassing local install-plan validation.

## 3. Fleet Controller Integration
*   **Architecture:** Designed for enterprise management. Instances routinely pull policy updates from a central fleet controller.
*   **Subsystem Toggles:** Admins can remotely deploy or revoke subsystems (e.g., pushing the `winpodx` subsystem image to all developer laptops overnight) simply by updating the fleet policy.

## 4. Planned OTA updates

The current release repart layout has one root slot and no functioning A/B updater. `systemd-sysupdate` transfers, boot counting, rollback policy, and independent extension updates remain planned architecture.

The target design is:
*   **A/B Root Updates:** A future repart layout could maintain two root slots so `systemd-sysupdate` can write a new base image to an inactive slot.
*   **Atomic Swaps:** The intended design would pair `systemd-boot` boot counting with the inactive slot and a tested rollback policy. None of that is configured by the current single-root release layout.
*   **Independent Sysext Updates:** A future update manifest could track selected `.sysext.raw` images independently. The repository currently builds and merges extensions, but does not provide this end-to-end OTA transfer workflow.
*   **Automated delivery:** CI may eventually publish signed images and transfer metadata. Devices do not currently pull and apply such updates automatically.

## 5. Build Orchestration & Versioning
To prevent CI/CD pipelines and AI agents from executing brittle sequences of bash commands, AppMageOS relies on structured orchestration.
*   **The Builder CLI (`Just`):** The entire build pipeline is wrapped using `just` (a modern Rust-based command runner). Developers and AI agents trigger builds using commands like `just build-os` or `just setup-dev`. This abstracts away the complexity of `mkosi` arguments and guarantees identical execution locally and in CI.
*   **Versioning (`mkosi.version`):** `mkosi.version` is a plain SemVer string, bumped deliberately as part of the release workflow — not an executable `git describe` script. Automatic, commit-derived versioning was considered and rejected: releases need a human-meaningful, monotonically-ordered version a user can reason about, not a raw commit descriptor. `mkosi`'s native version file support still applies (the generated `.raw` image name and `/etc/os-release`'s `VERSION_ID` are both driven from this file, via `scripts/build-os.sh`), and `mkosi bump`/`--auto-bump` must not be used — the release workflow is the only thing that changes this file. See [Release Engineering](../../../specs/release-engineering.md) for the full versioning and build-numbering policy, and Workflow System for how the release procedure itself is defined and followed.
