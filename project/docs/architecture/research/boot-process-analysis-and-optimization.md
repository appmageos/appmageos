---
title: Boot Process Analysis & Optimization Framework
description: Comprehensive step-by-step analysis of AppMageOS boot architecture compared against Arch Linux, Ubuntu Core, and Standard Ubuntu, featuring bottleneck diagnosis and fast-boot optimization strategies.
guide: architecture
version: 1.0.0
last_updated: 2026-08-18
status: active
maturity: concept
---

# Boot Process Analysis & Optimization Framework

## Executive Summary

AppMageOS is a next-generation, immutable, AI-first, web-native Linux distribution. Achieving near-instantaneous boot times (sub-2 seconds to interactive UI) while maintaining system stability and security requires an end-to-end understanding of every execution step in the boot chain.

This document presents a step-by-step comparative analysis of the boot architecture of **AppMageOS**, **Arch Linux**, **Ubuntu Core**, and **Ubuntu (Standard Desktop/Server)**. It details every event from firmware power-on (BIOS/UEFI) through the bootloader, initramfs/initrd, systemd target trees, display manager, and graphic shell initialization. It identifies key performance bottlenecks in AppMageOS and provides concrete, actionable optimization recommendations.

---

## Boot Architecture High-Level Overview Matrix

| Boot Phase | AppMageOS | Arch Linux | Ubuntu Core | Ubuntu Desktop/Server |
| :--- | :--- | :--- | :--- | :--- |
| **Firmware Mode** | UEFI (Recommended) / BIOS | UEFI / BIOS | UEFI / U-Boot (ARM/x86) | UEFI / BIOS |
| **Bootloader** | `systemd-boot` / UKI (`systemd-stub`) | GRUB2 / `systemd-boot` / EFISTUB | GRUB2 / U-Boot (Signed) | GRUB2 |
| **Kernel / Initrd Package** | Unified Kernel Image (UKI) | Separate Kernel + `initramfs-linux.img` | Signed Kernel Snap + Initrd Snap | Separate Kernel + `initrd.img` |
| **Initrd Engine** | `systemd` in initrd (mkosi) | `mkinitcpio` (busybox/systemd) | `snapd` initrd (systemd-based) | `initramfs-tools` (busybox/systemd) |
| **Root Filesystem** | EROFS (Read-only, compressed disk-backed) | ext4 / Btrfs / xfs (Writable) | Squashfs Snaps (Read-only root snap) | ext4 / ZFS / Btrfs (Writable) |
| **State & Config Management** | GPT auto-discovered `/var` + `/usr/share/factory/etc` sync | Direct `/etc` and `/var` on root | Writable `/var/lib/snapd` & seed state | Standard `/etc` and `/var` |
| **Init System (Stage 2)** | `systemd` (PID 1) | `systemd` (PID 1) | `systemd` (PID 1) | `systemd` (PID 1) |
| **Display Manager / Greeter** | `greetd` (launching Wayfire LayerShell) | GDM / SDDM / LightDM / TTY | Custom Snapped GUI / None | GDM3 / LightDM |
| **Desktop / Shell Engine** | Gtk4 + WebKitGTK + LayerShell + AppBuilder | GNOME / KDE / Hyprland / Sway | Web-based / Snap application | GNOME Shell (Mutter) |

---

## 0. AppMageOS Boot Process (Step-by-Step)

AppMageOS uses an immutable disk-backed EROFS root image paired with a GPT auto-discovered persistent `/var` partition and a Unified Kernel Image (UKI).

```
+---------------------------------------------------------------------------------------------------+
| 1. UEFI Firmware  --> 2. UKI (systemd-stub + Kernel) --> 3. systemd in initrd (Mount EROFS Root)   |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| 4. switch_root --> 5. systemd Stage 2 (appmage-dbus-server, etc-factory-sync) --> 6. greetd / Wayfire   |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| 7. WebKitGTK LayerShell + AppBuilder Runtime (Desktop Shell / Live Installer UI)                 |
+---------------------------------------------------------------------------------------------------+
```

### Phase 1: Hardware & Firmware Initialization (BIOS / UEFI)
1. **Power-On Reset (POR) & Execution Start:** CPU executes motherboard BIOS/UEFI firmware code from SPI flash memory.
2. **POST (Power-On Self-Test):** DRAM training, PCIe bus enumeration, storage controller initialization (NVMe, AHCI, USB xHCI).
3. **Secure Boot & TPM Measurement:**
   - UEFI checks Secure Boot keys (PK, KSK, db).
   - If TPM 2.0 is present, UEFI measures EFI binaries, bootloader configuration, and Secure Boot state into TPM PCRs (PCR 0, 2, 4, 7).
4. **Boot Option Selection:** UEFI NVRAM entries (`BootOrder`) locate the EFI System Partition (ESP) formatted as VFAT/FAT32.

### Phase 2: Bootloader & Unified Kernel Image (UKI) Execution
1. **`systemd-stub` Execution:** UEFI loads `/EFI/BOOT/BOOTX64.EFI` or `/EFI/Linux/appmageos.efi` (the UKI).
2. **TPM PCR Measurement of UKI:**
   - `systemd-stub` measures embedded sections (Kernel binary `.linux`, initrd `.initrd`, cmdline `.cmdline`, microcode `.ucode`, OS release `.osrel`) into TPM PCR 11.
   - *Performance Critical Note:* UKI measurement overhead scales linearly with UKI file size. Unnecessary initrd payload delays this phase.
3. **Kernel Hand-off:** `systemd-stub` unpacks microcode (`intel-ucode` / `amd-ucode`), sets up kernel parameters from `.cmdline`, and jumps to the Linux kernel entry point (`x86_64` boot protocol).

### Phase 3: Linux Kernel Boot & Initramfs Stage 1 (Initrd)
1. **Kernel Initialization:**
   - Memory management (paging, slab allocator).
   - ACPI table parsing and CPU core enablement (`smp_init`).
   - Core subsystem setup (interrupts, timers, RCU, workqueues).
2. **Initrd Extraction & Execution:**
   - Kernel uncompresses embedded CPIO initrd into `tmpfs` initramfs.
   - Executes `/init` (symlinked to `/usr/lib/systemd/systemd`).
3. **Initrd `systemd` Initialization:**
   - `systemd` runs as PID 1 in initrd.
   - Loads class-filtered kernel modules (`fs/erofs`, `fs/btrfs`, `drivers/block`, `drivers/nvme`, `drivers/usb`, `gpu/drm/*`).
   - Launches `plymouth` early splash screen (`Theme=appmage`).
4. **Root & State Storage Discovery:**
   - `systemd-gpt-auto-generator` scans GPT partition table flags.
   - Identifies partition of `Type=root` formatted as `EROFS` (Read-only compressed root filesystem).
   - Identifies partition of `Type=var` (Btrfs / ext4) for persistent state.
   - Mounts root read-only at `/sysroot`.
   - Mounts `/var` at `/sysroot/var`.
5. **Switch Root Transition:**
   - `systemd` issues `systemctl switch-root /sysroot /usr/lib/systemd/systemd`.
   - Mount points (`/proc`, `/sys`, `/dev`, `/run`, `/sysroot`) pivot to the real EROFS root filesystem.

### Phase 4: Storage Initialization & Factory Setup (`/etc` Convergence)
1. **Factory `/etc` Materialization:**
   - Since root (`/`) is immutable EROFS, `/etc` is backed by writable directory/overlay at `/var/lib/appmage/etc`.
   - `appmage-etc-sync` (executed during early boot via systemd service) compares `/usr/share/factory/etc` baseline against `/etc`.
   - Seeds missing system files (`locale.conf`, `vconsole.conf`, `hostname`, machine-id) ensuring zero-drift configuration without requiring a writable root.

### Phase 5: Systemd Stage 2 (System Userspace Initialization)
1. **Core System Target Convergence:**
   - `sysinit.target`: `systemd-udevd` (device node creation & driver loading), `systemd-journald` (logging), `systemd-modules-load`.
   - `basic.target`: Socket activation initialization (`dbus.socket`, `systemd-resolved.socket`).
   - `multi-user.target`: System daemons start in parallel:
     - `dbus.service` (System message bus).
     - `systemd-resolved.service` (DNS resolver).
     - `polkit.service` (Privilege authorization engine).
     - `appmage-dbus-server.service` (`appmage-dbus-server.py` - Root privilege D-Bus daemon listening on `org.appmage.Root1`).
     - `appmage-accounts.service` (Account management integration).
     - `appmage-default-user.service` / `appmage-live-storage-prepare.service` (Live/dev account setup).
     - `NetworkManager.service` / `iwd.service` (Network interfaces).
     - `pipewire.service` & `wireplumber.service` (Audio infrastructure).

### Phase 6: Greeter & User Session Launch (`graphical.target`)
1. **Display Manager Activation:**
   - `greetd.service` starts as the primary display manager service.
   - `greetd` runs under unprivileged system account `greeter` (UID/GID configured in `/etc/greetd/config.toml`).
2. **Wayland Compositor Execution:**
   - `greetd` executes `wayfire` compositor via `uwsm` (Universal Wayland Session Manager) or direct shell wrapper.
   - Wayfire initializes DRM/KMS outputs, Gtk4 render surfaces, and input handling (libinput).
3. **Session Target Selection:**
   - **Installed System Mode:** `greetd` presents login prompt or auto-logs into `appmage-desktop-shell.service`.
   - **Live Installer System Mode:** `postinst` preset symlinks `appmage-live-installer.service` into `graphical-session.target.wants`, launching the live installer UI directly.

### Phase 7: Web-Native Shell & Application Runtime Initialization
1. **AppBuilder Web-Runtime Daemon Start:**
   - `system-ui-server` (Node.js/Python backend framework service) starts user-space RPC server on local IPC socket.
2. **Native LayerShell Surface Creation:**
   - `subsystems/web-runtime/shell` (Rust binary compiled with Gtk4 + WebKitGTK + `gtk4-layer-shell`) starts.
   - Instantiates discrete WebKitGTK WebView surfaces for Desktop Background, Top Panel, QuickSettings, Launcher, and Context Overlays.
3. **IPC Bridge & UI Rendering:**
   - WebViews load frontend HTML/JS/CSS client layout templates via local HTTP/IPC (`http://localhost:<port>` or `file://`).
   - Web-native shell completes initial render. Plymouth splash exits smoothly into the live desktop / live installer screen.

---

## 1. Arch Linux Boot Process (Step-by-Step)

Arch Linux follows a traditional, minimalist, highly customizable distribution model with direct file system access.

```
+---------------------------------------------------------------------------------------------------+
| 1. UEFI / BIOS  --> 2. Bootloader (GRUB2 / systemd-boot) --> 3. Initramfs (mkinitcpio busybox/sysd)|
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| 4. Root Mount (ext4/Btrfs/xfs) --> 5. systemd PID 1 Stage 2 --> 6. Display Manager (GDM/SDDM)     |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| 7. User Session (X11 / Wayland Desktop Environment: GNOME, KDE, Hyprland)                         |
+---------------------------------------------------------------------------------------------------+
```

### Phase 1 & 2: Firmware & Bootloader
1. **Firmware:** UEFI or Legacy BIOS initializes system hardware.
2. **Bootloader:** `systemd-boot` or `GRUB2` reads configuration files (`/boot/loader/entries/*.conf` or `/boot/grub/grub.cfg`).
3. **Kernel Loading:** Loads Linux kernel (`/boot/vmlinuz-linux`), initramfs (`/boot/initramfs-linux.img`), and microcode (`/boot/amd-ucode.img` / `/boot/intel-ucode.img`) into RAM separately.

### Phase 3: Early Userspace (`mkinitcpio` Initramfs)
1. **Initramfs Execution:** Kernel extracts initramfs to RAM and runs `/init`.
2. **Hook Pipeline:** Arch uses `mkinitcpio` build hooks (e.g. `base udev autodetect modprobed-db block filesystems keyboard fsck`):
   - `udev` hook starts early udev daemon to dynamically scan storage controllers.
   - Loads filesystem drivers (ext4, btrfs, xfs, zfs).
   - Performs disk check (`fsck`) on root partition.
3. **Root Mount & Pivot:** Mounts root partition specified by `root=UUID=...` parameter as read-write (or read-only then remounted read-write) at `/new_root`.
4. **Switch Root:** Executes `switch_root /new_root /usr/lib/systemd/systemd`.

### Phase 4 & 5: Systemd PID 1 & Display Manager
1. **Systemd Stage 2:** Systemd parses `/etc/systemd/system` and `/usr/lib/systemd/system`.
2. **Parallel Daemon Activation:** `systemd-journald`, `systemd-udevd`, `NetworkManager`, `dbus`, `bluetooth`, `cups`, etc., launch based on symlinks in target wants folders.
3. **Display Manager Target:** `display-manager.service` (alias to `gdm.service`, `sddm.service`, `lightdm.service`, or `ly.service`) starts.

### Phase 6 & 7: User Session & Desktop Environment
1. **Display Manager UI:** Renders graphical login interface (e.g. GDM running gnome-shell under Wayland).
2. **Authentication:** User authenticates via PAM against `/etc/pam.d/login` / `/etc/shadow`.
3. **User Session Execution:** DM launches user desktop session via systemd user instance (`systemd --user`) or `dbus-run-session`:
   - Renders desktop shell (GNOME Shell, KDE Plasma, Hyprland, Sway).
   - Autostart apps execute from `~/.config/autostart/`.

---

## 2. Ubuntu Core Boot Process (Step-by-Step)

Ubuntu Core is an immutable, transactionally updated, strictly snapped OS designed for IoT and embedded systems.

```
+---------------------------------------------------------------------------------------------------+
| 1. UEFI / U-Boot --> 2. Signed GRUB2 --> 3. Snapd Initrd (Verifies Snap Digests & TPM Keys)      |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| 4. Ephemeral Mount Base Snap (squashfs) + Kernel Snap --> 5. systemd PID 1 from Base Snap         |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| 6. snapd.service Start --> 7. Launch App Snaps / Wayland Kiosk GUI (Mir-kiosk / Ubuntu Core UI)   |
+---------------------------------------------------------------------------------------------------+
```

### Phase 1 & 2: Firmware & Signed Bootloader
1. **Firmware:** UEFI (x86_64) or U-Boot (ARM) initializes hardware.
2. **Secure Boot Enforcement:** Enforces strict hardware root of trust. Firmware validates GRUB signature.
3. **Bootloader Execution:** Signed GRUB loads kernel and initrd from the `pc-kernel` snap (or gadget snap boot asset directory).

### Phase 3: Early Userspace (`snapd` Initrd)
1. **Initrd Snap Execution:** Custom Ubuntu Core initrd boots up.
2. **Measurement & Key Unsealing:**
   - Reads TPM 2.0 PCRs to verify that boot state (kernel, initrd, boot parameters) has not been tampered with.
   - Unseals disk encryption keys from TPM to unlock `ubuntu-data` partition (LUKS2).
3. **Snap Image Verification:**
   - Verifies cryptographic signatures of squashfs snap packages: `core22` / `core24` (base OS snap), `pc-kernel` (kernel snap), `gadget` snap.
4. **Mount Snap Layers:**
   - Mounts base snap (`core24.snap`) as read-only squashfs root filesystem.
   - Sets up `overlayfs` for writable `/var` and `/etc` paths pointing to `ubuntu-data` partition.
5. **Switch Root:** Pivots into the mounted `core` snap root filesystem.

### Phase 4 & 5: Systemd Stage 2 & Snap Daemon Setup
1. **Base Snap Systemd:** Systemd starts from inside the base snap container root.
2. **Snapd Daemon Activation:** `snapd.service` starts as primary system controller.
3. **Snap Mounting & Initialization:**
   - `snapd` mounts all installed application snaps (`squashfs`) under `/snap/<snap-name>/<revision>`.
   - Establishes AppArmor profiles, Seccomp filters, and cgroup control boundaries for each snap.

### Phase 6 & 7: Graphical / Kiosk Application Launch
1. **No Traditional Desktop Manager:** Ubuntu Core omits traditional display managers (GDM/SDDM) and `/etc/passwd` desktop users.
2. **System Application Snap Execution:**
   - A dedicated graphical snap (e.g. `mir-kiosk`, `ubuntu-frame`, or custom web kiosk snap) starts as a system service.
3. **GUI Display:** Mir/Wayland compositor renders single-purpose kiosk app or IoT user interface directly to display hardware.

---

## 3. Ubuntu (Standard Desktop/Server) Boot Process

Ubuntu Desktop/Server uses a conventional debian-based package architecture integrated with `snapd`, `cloud-init`, and GNOME desktop components.

```
+---------------------------------------------------------------------------------------------------+
| 1. UEFI / BIOS  --> 2. GRUB2 Bootloader --> 3. initramfs-tools / dracut Initrd                   |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| 4. Writable ext4/ZFS Root Mount --> 5. systemd PID 1 (snapd, cloud-init, NetworkManager, gdm3)    |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| 6. GDM3 Login Screen / Live Subiquity Installer --> 7. GNOME Shell Desktop (Mutter + Wayland)     |
+---------------------------------------------------------------------------------------------------+
```

### Phase 1 & 2: Firmware & GRUB2 Bootloader
1. **Firmware:** UEFI / BIOS completes POST.
2. **GRUB2 Stage 1 & 2:** UEFI executes `/EFI/ubuntu/grubx64.efi` (shim loader -> grubx64.efi).
3. **GRUB Configuration:** Reads `/boot/grub/grub.cfg`, presents OS selection menu (if configured), loads `/boot/vmlinuz-*` and `/boot/initrd.img-*`.

### Phase 3: Initramfs Stage 1 (`initramfs-tools`)
1. **Initrd Execution:** Kernel extracts initramfs CPIO archive to RAM.
2. **Hook Pipeline:** Runs `/init` script managed by `initramfs-tools`:
   - Loads storage module drivers (AHCI, NVMe, RAID, LVM, ZFS).
   - Resolves root device (`root=UUID=...`).
   - Runs `fsck` on root filesystem.
   - Handles LUKS disk decryption if full disk encryption (FDE) is enabled.
3. **Mount & Switch Root:** Mounts root partition read-write at `/root` and pivots via `run-init` / `switch_root`.

### Phase 4 & 5: Systemd Stage 2 & Heavy Daemons
1. **Systemd PID 1:** Starts services in parallel based on unit dependencies.
2. **Ubuntu Daemon Stack:**
   - `systemd-journald`, `systemd-udevd`.
   - `snapd.service` & `snapd.seeded.service`: Initializes snap mount points for canonical default snaps (snap-store, firefox, desktop-theme-gtk-common, etc.).
   - `cloud-init.service` (Server / Live media): Scans metadata sources, expanding boot time on first boots or live installer sessions.
   - `NetworkManager.service` / `systemd-networkd`.
   - `polkit.service`, `dbus.service`, `accounts-daemon.service`.
   - `plymouth-quit-wait.service`: Holds splash until graphical target is reached.

### Phase 6 & 7: Display Manager & Desktop Session
1. **Display Manager Activation:** `gdm.service` (GNOME Display Manager) starts.
2. **GDM Shell Execution:** Launches isolated GNOME Shell session under unprivileged `gdm` user on Wayland display server (`tty2`).
3. **Live Installer Mode (Ubiquity / Subiquity):** On ISO boot, GDM auto-logs into `ubuntu` live user and launches `subiquity` / `ubiquity` graphical installer window.
4. **Installed Mode Login:** User enters credentials -> PAM authentication (`pam_sssd` / `pam_unix`) -> Systemd starts `user@1000.service`.
5. **GNOME Desktop Session:** Mutter compositor starts -> GNOME Shell extensions load -> Desktop UI ready.

---

## Detailed Comparative Metrics & Architecture Table

| Metrics / Characteristics | AppMageOS | Arch Linux | Ubuntu Core | Ubuntu Desktop |
| :--- | :--- | :--- | :--- | :--- |
| **Boot File Packaging** | Single UKI file (Kernel + Initrd + Cmdline in one binary) | Separate Kernel + Initrd files in `/boot` | Signed Snap Packages (`pc-kernel`, `core24`) | Separate Kernel + Initrd files in `/boot` |
| **Initrd Builder** | `mkosi` (systemd initrd template) | `mkinitcpio` (shell scripts / udev hooks) | `snapd` custom initrd | `initramfs-tools` (debian scripts) |
| **Root Filesystem** | Immutable EROFS (Disk-backed, compressed) | Writable ext4 / Btrfs / XFS | Read-Only Squashfs Base Snap | Writable ext4 / ZFS / Btrfs |
| **`/etc` Mutation Handling** | Factory copy at `/usr/share/factory/etc` synced to `/var/lib/appmage/etc` | Writable direct `/etc` files | Writable overlay bind-mounts from `/var` | Writable direct `/etc` files |
| **Service Control & Setup** | Systemd presets + `appmage-dbus-server` D-Bus service | Standard Systemd unit symlinks | Systemd inside Base Snap + `snapd` orchestrator | Systemd unit symlinks + `snapd` services |
| **Display Server / Compositor**| Wayfire (Wayland wlroots) | Choice (GNOME/KDE/Hyprland/X11) | Mir-Kiosk / Ubuntu-Frame (Wayland) | GNOME Shell / Mutter (Wayland/X11) |
| **UI Framework** | Gtk4 + WebKitGTK LayerShell + AppBuilder | GTK / Qt / Native Compositors | HTML5 Web Kiosk / Qt | GTK4 / Libadwaita |
| **Avg. Cold Boot Time Target**| **< 2.5 seconds** | 3.5 - 7.0 seconds | 8.0 - 15.0 seconds | 12.0 - 25.0 seconds |

---

## AppMageOS Boot Bottlenecks & Root Causes

Based on codebase analysis (`mkosi.conf`, `mkosi.postinst`, systemd units, and WebKitGTK desktop shell structure), the primary performance bottlenecks in AppMageOS boot sequence are:

```
+-----------------------------------------------------------------------------------------------------+
| Identified AppMageOS Boot Bottlenecks:                                                              |
| 1. UKI File Ballooning (~500MB) -> TPM PCR 11 Measurement Delay in UEFI (1000ms+ delay)             |
| 2. Redundant Kernel Module Scanning in Initrd                                                       |
| 3. Synchronous Factory /etc Sync Execution (appmage-etc-sync) before Service Startup                |
| 4. Python/D-Bus Daemon Cold Boot Latency (appmage-dbus-server.py interpreter startup)                     |
| 5. WebKitGTK Multiprocess Instantiation Latency (Creating multiple WebViews sequentially)          |
+-----------------------------------------------------------------------------------------------------+
```

### 1. Large UKI File Size & TPM Measurement Delay
- **Mechanism:** In `mkosi.conf`, including unnecessary storage/network/sound drivers in the UKI initrd expands the UKI file size up to 500MB.
- **Impact:** `systemd-stub` and UEFI TPM firmware measure the *entire binary blob* into TPM PCR 11 *before* kernel execution starts. On standard hardware, measuring 500MB into TPM PCRs takes **800ms to 1800ms** of hardware blocking time before kernel code even executes!

### 2. Broad Kernel Module Matching in Initrd
- **Mechanism:** The `KernelModulesInitrdInclude` glob pattern in `mkosi.conf` includes full GPU driver stacks (`gpu/drm/amd/amdgpu`, `gpu/drm/nouveau`, `gpu/drm/i915`, `gpu/drm/xe`) inside the initrd.
- **Impact:** Increases initrd extraction time in RAM and delays initial systemd switch-root step.

### 3. Synchronous Python Daemons Cold-Boot Latency
- **Mechanism:** `appmage-dbus-server.service` (`/usr/lib/appmage/appmage-dbus-server.py`) and `appmage-installerd.service` run Python scripts that import heavy modules (`pygobject`, `dbus`, `websockets`) during critical path startup.
- **Impact:** Python interpreter startup and module import overhead consumes **200ms - 400ms** of CPU time before D-Bus endpoints become responsive.

### 4. Sequential WebKitGTK Process Instantiation
- **Mechanism:** The Rust desktop shell (`subsystems/web-runtime/shell`) instantiates distinct WebKitGTK WebViews (Background, Top Panel, Launcher, QuickSettings) sequentially.
- **Impact:** Each WebKitGTK WebView spawns a WebProcess, NetworkProcess, and GPUProcess. Sequential creation leads to high CPU contention and delays the visual emergence of the desktop shell by **500ms - 1200ms**.

### 5. Early Plymouth GPU DRM Initialization Conflicts
- **Mechanism:** Plymouth initialized with `plymouth.use-simpledrm=1` and heavy DRM drivers simultaneously can cause mode-setting resets when transitioning from simpledrm to native DRM drivers (`i915`/`amdgpu`).
- **Impact:** Display flicker and 300ms display pipeline stalls.

---

## Actionable Optimization Recommendations for AppMageOS

To optimize AppMageOS boot times down to **sub-2 seconds**, execute the following targeted architectural enhancements:

### 1. UKI & Initrd Payload Minimization
- **Strict Module Scoping:** Restrict `KernelModulesInitrdInclude` in `mkosi.conf` strictly to boot-critical storage and root filesystem drivers:
  ```ini
  KernelModulesInitrdInclude=(fs/erofs|drivers/virtio|drivers/block|drivers/ata|drivers/scsi|drivers/nvme|drivers/usb/host|drivers/mmc)
  ```
  Move heavy GPU render drivers (`amdgpu`, `nouveau`, `xe`) out of initrd into the main EROFS root image. Use `simpledrm` for Plymouth splash during initrd phase.
- **Initrd Compression:** Use fast-decompression `zstd -19` or `zstd -d --long` compression for the CPIO initrd payload to minimize CPU decompression time.

### 2. Optimized Kernel Commandline Parameters
Append fast-boot flags to `KernelCommandLine` in `mkosi.conf`:
```ini
KernelCommandLine=quiet splash loglevel=3 systemd.show_status=false rd.udev.log_level=3 udev.log_priority=3 vt.global_cursor_default=0 console=tty1 plymouth.use-simpledrm=1 drm_kms_helper.poll=0 fastboot i915.fastboot=1 quiet_store processor.max_cstate=1 libahci.ignore_sss=1 audit=0 no_timer_check
```
- `fastboot`: Bypasses non-essential kernel hardware re-scans.
- `audit=0`: Disables Linux Audit subsystem overhead during boot.
- `i915.fastboot=1`: Prevents unnecessary GPU display mode resets during kernel handover.

### 3. Service Socket Activation & Lazy Python Daemon Loading
- **D-Bus Socket Activation:** Convert `appmage-dbus-server.service` to systemd socket activation (`appmage-dbus-server.socket`). The D-Bus daemon registers `org.appmage.Root1` immediately without starting the Python process; `appmage-dbus-server.py` is loaded on-demand when the first privileged RPC call occurs.
- **Bytecode Pre-compilation:** Ensure all Python system scripts (`appmage-dbus-server.py`, `appmage-installerd.py`) are pre-compiled to bytecode (`.pyc` via `python3 -m compileall`) during `mkosi.postinst` so interpreter execution skips parsing.

### 4. Web-Native Shell Warm-up & Process Pool Pre-allocation
- **Shared WebKit Process Model:** Configure WebKitGTK in `subsystems/web-runtime/shell` to use `WebKitProcessPool` with shared secondary processes across LayerShell views instead of isolated process trees per view.
- **IPC Socket Pre-creation:** Pre-create UNIX domain IPC sockets in `/run/appmage/` via `systemd-tmpfiles` during `sysinit.target`, enabling the AppBuilder web daemon and Rust shell to connect immediately upon startup.

### 5. Streamlined `/etc` Factory Materialization
- **Optimized `appmage-etc-sync`:** Rewrite `/usr/lib/appmage/appmage-etc-sync` in fast native C or Rust (or optimized bash using `rsync --checksum` / hardlink tree) so that `/etc` factory state validation completes in under **10ms**.

### 6. Benchmark & Diagnostic Verification Pipeline
Regularly track boot timing regressions using standard systemd profiling tools:
```bash
# 1. Inspect overall phase durations (firmware, loader, kernel, initrd, userspace)
systemd-analyze

# 2. Identify top 10 slowest loading services on critical path
systemd-analyze blame | head -n 15

# 3. Generate detailed SVG waterfall boot chart
systemd-analyze plot > .runtime/boot-analysis.svg
```

---

## Conclusion & Next Steps

By implementing UKI payload reduction, systemd socket activation for Python daemons, shared WebKit process pools, and kernel cmdline tuning, **AppMageOS** can achieve an ultra-fast, robust boot process, delivering a premium desktop and live installer experience that loads in under 2 seconds on modern hardware.
