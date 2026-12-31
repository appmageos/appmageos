---
title: "Step 1: System Requirements"
description: What your computer or virtual machine needs to run AppMageOS 0.4.
guide: user
category: installation
version: 0.4.0
last_updated: 2026-12-29
maturity: implemented
---

# System Requirements

What your computer or virtual machine needs to run AppMageOS 0.4.


## Overview

AppMageOS is optimized for modern **x86_64** hardware and virtualization environments. Here are the minimum and recommended specifications.

## Hardware Specification Matrix

| Component | Minimum Specification | Recommended Specification |
| :--- | :--- | :--- |
| **Architecture** | **x86_64** (Intel / AMD 64-bit) | **x86_64** with KVM hardware virtualization |
| **Processor** | 2-core 2.0 GHz CPU | 4-core 2.5 GHz CPU or better |
| **Memory (RAM)** | 4 GB RAM (Desktop only, no Android) | **8 GB RAM** (Desktop + Android Box) |
| **Graphics** | Mesa/VirtIO-GPU compatible GPU | Hardware accelerated OpenGL/Vulkan GPU |
| **Storage** | 40 GB disk to give AppMageOS a whole drive; about 40 GB of free space to install alongside another system; 16 GB USB drive to try it live, 64 GB to keep using it as a portable USB | 64 GB or more on an SSD; 128 GB or more for Android or Windows apps and several accounts |
| **Network** | VirtIO / standard Ethernet interface | High-speed Ethernet / Wi-Fi |

> [!IMPORTANT]
> **The 4 GB minimum is desktop-only.** The Android Box (Waydroid)
> needs real memory to actually run smoothly, on top of the desktop itself —
> **plan on 8 GB** if you intend to install and use Android apps at all. Below
> that, Android will run poorly or fail to start reliably. This applies
> equally to virtual machines: whatever RAM you allocate to the VM is what
> AppMageOS sees, so give a VM at least 8 GB too if you want Android to work,
> not just the host machine's own total RAM.

## How the space is used

An installed AppMageOS divides its drive like this:

| Part | Size | What it holds |
| :--- | :--- | :--- |
| Boot partition (EFI) | 1 GB | The boot loader and the system's boot files |
| System slot A | 10 GB reserved | The running system, which fills only a part of the slot |
| System slot B | 10 GB reserved | Where the next update is written, so a failed update can fall back |
| Two integrity checks (verity) | 128 MB each | Fingerprints that let the system detect tampering or disk damage |
| Data (`/var`) | the rest of the drive | Your accounts, apps, Android and Windows apps, downloads and settings |

The two system slots are reserved, not filled. Installing writes only the
system itself, so it takes minutes, not the time needed to
write 20 GB. The spare room in each slot is there for future releases, which
grow over the years.

On a 40 GB drive, the smallest the installer accepts, the data partition
gets about 17 GB, which leaves room for your account but not much more. All
accounts' home folders share the data partition's free space with apps and
updates. Plan on 64 GB or more if more than one person will use the computer
or you want Android or Windows apps.

**Encryption needs a security chip.** AppMageOS encrypts the drive only on a
computer with a working security chip (most recent PCs have one; it may need
to be turned on in the firmware settings). Without
one, the computer is installed without encryption and the installer says so.

> [!NOTE]
> **Live mode specifically** doesn't use this disk-backed `/var` — it uses a
> RAM-backed area sized at 25% of the VM/machine's RAM instead, so app
> installs in live mode are limited by RAM, not disk. More RAM means more
> room for apps in a live session too.

## Supported Evaluation Targets

- **QEMU / KVM (Canonical Evaluation Target)**: Fully supported and recommended for evaluation. Uses virtio-gpu, virtio-net, and virtio-input drivers.
- **PCs and laptops (x86_64)**: Supported — install on their own drive or alongside Windows or Linux. UEFI firmware is required. On a computer with Secure Boot, turn it off or enroll AppMageOS's key: see [Secure Boot and AppMageOS](secure-boot.md).
- **VirtualBox / VMware**: Secondary / Community target. May require software rendering fallback if 3D acceleration is disabled.

> [!NOTE]
> **Architecture Target Note**: AppMageOS 0.4 runs only on **x86_64** computers. ARM devices, such as a Raspberry Pi or an Apple computer with an M chip, aren't supported yet.
