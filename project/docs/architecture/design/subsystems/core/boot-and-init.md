---
title: Boot & Initialization
description: Specifications for the immutable base, mkosi build process, and login management.
status: active
author: architecture-team
date: 2026-06-14
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# Boot & Initialization

## 1. The Arch Linux Base & `mkosi`
AppMageOS uses **Arch Linux** as its foundation to guarantee access to the latest kernels (6.18+) and Wayland protocols required for explicit sync and blur-free fractional scaling.

Boot branding is owned exclusively by the self-contained Plymouth `appmage`
two-step theme. The root image receives the theme from `mkosi.extra`, while
`mkosi.initrd.conf` explicitly overlays the corresponding configuration,
descriptor and image assets from `mkosi.initrd.include/mkosi.extra` into the default UKI
initrd. Replacing package-owned `archlinux-logo` or spinner assets is forbidden:
package upgrades and image rebuilds legitimately restore those files, and the
selected theme must not depend on them.
The AppMage theme vendors Plymouth's small upstream two-step animation and
prompt asset set under its own directory, then supplies its own descriptor and
watermark. A descriptor plus watermark alone is not a complete two-step theme:
the plugin rejects it and falls back to the distribution default.
The generated kernel-modules initrd always includes `erofs`, because production
and live roots must be mountable before switch-root, plus the common VM, hypervisor, Intel,
AMD, and Nouveau DRM drivers and their dependencies. Plymouth intentionally
starts on SimpleDRM, the upstream portable early-boot path, and udev later loads
the hardware-specific driver by modalias. The QEMU Virtio GPU is the one
exception: `usr/lib/modules-load.d/appmage-vm-graphics.conf` loads
`virtio_gpu` before the Wayland session. The driver only binds where a matching
Virtio PCI device exists, so it is inert on other hardware. This prevents a
late or missed modalias handoff from leaving PipeWire without the DRM render
path needed by WebRTC screen capture.

`appmage-systemd-permissions.conf` also enforces `0755` on `/etc/systemd` and
`/etc/systemd/user` during boot. User systemd managers must traverse those
directories to discover portal and desktop-service configuration; an image
assembly umask must never make them root-private.
*   The base is generated using **`mkosi`** (Make Operating System Image).
*   `mkosi` ensures the system is completely un-opinionated and built from the ground up to rely 100% on `systemd`.

### Build Profiles (Hardware vs. Virtual)
The build uses mkosi profiles, but the common package set currently includes the mainstream firmware and hardware utilities. The `vm` profile adds guest integration packages, the `dev` profile layers writable development content on it, and the release profile selects the immutable repart layout. Image slimming remains active work; profile names alone must not be read as proof that packages are absent.

## 2. Disk-Backed Immutability
*   Production and live roots are EROFS filesystems mounted directly from their disk partition. They are never copied into RAM or backed by tmpfs.
*   Development uses a conventional writable ext4 root so `just sync` changes survive reboot and can be surfaced back into the image configuration.
*   Live mode leaves `/` disk-backed and selects `/var` before local filesystems complete: unconfigured Try boots receive a bounded tmpfs, while a committed portable USB setup mounts its Btrfs state directly. Installed and development modes use persistent `/var`.
*   Optional system capabilities are delivered through **`systemd-sysext`** images and merged read-only into `/usr` and `/opt`.

## 3. Systemd Absolutism
Legacy init systems and daemons are strictly prohibited.
*   **Networking:** Managed by `systemd-networkd` and `systemd-resolved`.
*   **Home Directories:** Managed by `systemd-homed` (providing encrypted, portable user profiles).
*   **Logging:** `systemd-journald`.

## 4. Login Manager & Shell (greetd & os-shell)
*   **Manager:** `greetd` is the systemd-native login daemon.
*   **Greeter:** Our custom web-native `shell` binary running in **Login Mode** (`shell --login-mode`) serves as the display manager interface.
*   **Environment:** The login prompt runs as a fullscreen WebKitGTK panel inside a minimal Wayfire configuration as the unprivileged `greeter` user.
*   **Readiness Polling:** The login shell waits for the framework-backed core service on port 7071 before loading `/login`.
*   **Desktop Transition:** The greeter authenticates the selected account and hands session startup to greetd/UWSM. Usernames and passwords are not fixed architecture constants.

## 4b. The `os-cfg` System Configuration CLI
To easily manage OS configurations such as automatic login, sessions, and system parameters, AppMageOS includes the custom **`os-cfg`** command-line utility. The tool codebase is stored in the core app's source directory (`src/bin/os-cfg.js`) and symlinked to `/usr/bin/os-cfg` during OS setup.

### Usage:
*   `os-cfg autologin status` — View the current automatic login configuration (enabled status, user, command).
*   `os-cfg autologin enable <username>` and `disable` change it with Root1's own code (`system_config.py`, `allow_autologin`): only for an account in `/etc/passwd` that is allowed to sign in. Every `systemd-homed` account is refused, whatever its storage, because homed opens a home only with the person's password and nobody types one at startup.
*   `os-cfg help` — Show the help menu.

## 5. Systemd Pre-Configuration
To ensure a completely unattended, ultra-fast boot sequence, we avoid brittle `chroot` bash scripts. Instead, we use `mkosi.extra/` and `mkosi.conf` to natively inject system state before the image is packed:
*   **Firstboot Bypass:** `Timezone`, `Locale`, and `Keymap` are explicitly defined in `mkosi.conf`. This permanently silences the interactive `systemd-firstboot` prompt that normally halts the boot sequence.
*   **Native Target Selection:** We inject an official `systemd` preset (`10-greetd.preset`) and a `/etc/systemd/system/default.target` symlink directly into the file tree. This guarantees `systemd` recognizes the GUI and boots straight to `graphical.target` without dropping to a text shell.
*   **Runtime Autostart:** The image installs the gateway and per-user `user-session-server@.service` runtime plus user-session units. Obsolete `web-runtime.service` and `appmage-framework-desktop.service` units are explicitly removed during synchronization.
*   **Boot Branding:** Plymouth uses an AppMage-owned `two-step` theme and AppMage-owned `watermark.png`/animation assets. Firmware background rendering is disabled, while the firmware's own pre-kernel logo remains visible until Plymouth takes over. QEMU does not suppress its firmware splash.

## 6. Disk Layout & Partitioning
The current release image has a single immutable root slot; A/B updates are roadmap work. Its repart definitions create an ESP, one EROFS root, and a growable Btrfs `/var` partition.

*   **Partition 1: The EFI System Partition (ESP)**
    *   Unencrypted and writeable at the boot level.
    *   Contains `systemd-boot` (the bootloader).
    *   Contains the **Unified Kernel Image (UKI)**. Instead of separate `vmlinuz` and `initramfs` files, the Kernel, RAM disk, microcode, and boot arguments are compiled into a single cryptographically signed UEFI binary.
*   **Partition 2: Root A (The Active OS)**
    *   Contains the core OS binaries (`/usr`, `/bin`, `/lib`, `/etc`).
    *   Mounted **Read-Only** by the kernel.
*   **Partition 3: Variable Data (`/var` and `/home`)**
    *   Persistent storage spanning the remainder of the disk.
    *   Contains user state, system logs, container state, and configurations.

### Subsystem Mounts (`/var/lib/extensions/`)
Since the root filesystem is read-only, optional host extensions are distributed as `.sysext.raw` (SquashFS/EROFS) images.
They are downloaded into the persistent `/var/lib/extensions/` directory. At boot (or instantaneously via hot-plugging), the `systemd-sysext` service uses **OverlayFS** to merge these images dynamically into the `/usr` tree in RAM, making them appear natively installed without altering the base OS.

## 8. Dev VM Display Constraints
The QEMU Dev VM currently uses SDL with `virtio-vga-gl` because that path preserves the expected 1280x720 resolution and GL behavior. Do not switch the default Dev VM display to GTK to work around input capture: GTK exposes `grab-on-hover=off`, but it introduces resolution/display regressions in this project.

Known local QEMU behavior:
* SDL accepts `gl`, `grab-mod`, and `show-cursor`; it does not accept `grab-on-hover`.
* `show-cursor=on` is not an input-grab fix and creates a double-cursor regression.
* QEMU's default SDL release chord is Ctrl+Alt+G.
* If SDL keyboard capture remains problematic, investigate SPICE/VNC/DBus display paths before changing resolution-critical SDL or GPU arguments.
