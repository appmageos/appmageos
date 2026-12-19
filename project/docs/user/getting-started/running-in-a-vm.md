---
title: "Running in a Virtual Machine"
description: How to evaluate AppMageOS in a VM on Windows, macOS, or Linux.
guide: user
category: installation
version: 0.3.0
last_updated: 2026-12-19
maturity: implemented
---

# Running in a Virtual Machine

No spare computer or USB drive handy? Running AppMageOS in a VM is the
easiest way to try it — nothing on your real computer is touched.

## Which tool do I need?

Your computer almost certainly doesn't have virtualization software
installed already — this is normal, you need to download one first, same as
any other program.

| Your computer | Use |
|---|---|
| **Windows** | [VirtualBox](#virtualbox-windows-macos-linux) — free, easiest to install, no command line |
| **macOS** | [VirtualBox](#virtualbox-windows-macos-linux) |
| **Linux** | [QEMU/KVM](#qemu-kvm-linux-only-best-performance) (best performance) or [virt-manager](#virt-manager-linux-gui-for-qemu-kvm) (same thing, with a GUI) |

You'll need the raw `.img` file either way — see
[Download & Verify](./download-and-verify.md) if you haven't
downloaded and decompressed it yet. Give the virtual machine a disk of at
least 40 GB if you plan to install AppMageOS inside it (0.2 needed 20 GB).

## VirtualBox (Windows, macOS, Linux)

1. Download and install [VirtualBox](https://www.virtualbox.org/) — free,
   available for all three platforms.
2. Open VirtualBox and click **New**.
3. Give it a name (e.g. "AppMageOS"). VirtualBox should auto-detect
   **Type: Linux**, **Version: Other Linux (64-bit)** from the name — set
   these manually if it doesn't.
4. **Memory size**: at least 4096 MB (4 GB) for desktop-only, **8192 MB
   (8 GB) if you plan to try the Android Box** — see
   [System Requirements](./system-requirements.md).
5. **Hard disk**: choose **Use an existing virtual hard disk file**, click
   the folder icon, and select your decompressed `AppMageOS-0.3.0-x86_64.img`
   file directly — you do not need to create a new virtual disk.
6. Click **Create**.
7. Before starting it, select the new VM, click **Settings**:
   - **System → Processor**: at least 2 CPUs (4 recommended).
   - **Display → Screen**: set **Video Memory** to the maximum available, and
     enable **3D Acceleration** if present.
8. Click **Start** to boot AppMageOS.

> [!WARNING]
> VirtualBox is a **secondary, community-tested target** for this Technical
> Preview — QEMU/KVM is what AppMageOS is actually developed and verified
> against. VirtualBox should work fine for exploring the desktop and apps,
> but if 3D acceleration isn't available, expect software-rendered graphics
> (slower, but functional) rather than a hard failure.

## QEMU / KVM (Linux only, best performance)

QEMU/KVM is the canonical, most-tested target for AppMageOS — if you're on
Linux with hardware virtualization support, this is the best experience.

### Prerequisites
Ensure `qemu-system-x86_64` and `kvm` are installed on your Linux host system.

### Recommended Launch Command

Attach the decompressed image directly as a virtio block device:

```bash
qemu-system-x86_64 \
  -enable-kvm \
  -m 8192 \
  -smp 4 \
  -vga virtio \
  -display default,show-cursor=on \
  -device virtio-net-pci,netdev=n1 \
  -netdev user,id=n1 \
  -drive file=AppMageOS-0.3.0-x86_64.img,format=raw,if=virtio
```

### Key Parameters Explained

- **`-enable-kvm`**: Enables hardware CPU virtualization for native desktop responsiveness.
- **`-m 8192`**: Allocates 8 GB of RAM to the virtual machine — see [System Requirements](./system-requirements.md) for why this matters if you want to try Android. Drop to `4096` for a desktop-only, no-Android evaluation.
- **`-vga virtio`**: Provides smooth Wayland desktop rendering via VirtIO graphics.
- **`-drive file=...,format=raw,if=virtio`**: Attaches the disk image directly — the same medium a real machine boots from a USB drive. With no `installed.json` written yet, it boots straight into the installer/live environment.

## virt-manager (Linux GUI for QEMU/KVM)

The same QEMU/KVM engine as above, with a graphical front-end instead of a
command line:

1. Open **Virt-Manager** on your host system.
2. Select **New Virtual Machine** → **Import existing disk image**.
3. Browse and select `AppMageOS-0.3.0-x86_64.img`.
4. Set OS type to **Arch Linux** or **Generic Linux 2024**.
5. Memory: **8192 MB** (or **4096 MB** for desktop-only), CPUs: **4**.
6. Select **VirtIO** for Display Graphics, Storage, and Network Adapter.
7. Click **Finish** to start the installer/live session.

## VMware

VMware hasn't been tested with AppMageOS 0.3. It may
work similarly to VirtualBox (import the raw `.img` as a disk), but treat it
as unverified — use VirtualBox or QEMU/KVM if you want a target that's
actually been checked.
