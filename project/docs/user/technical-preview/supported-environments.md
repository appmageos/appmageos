---
title: Supported Hardware & Environments
description: The computers and virtual machines AppMageOS 0.4 runs on.
guide: user
category: technical-preview
version: 0.4.0
last_updated: 2026-12-29
maturity: implemented
---

# Supported Hardware & Environments

AppMageOS 0.4 runs on 64-bit Intel and AMD computers. The full list of what a
computer needs is in [System Requirements](../getting-started/system-requirements.md).

## Computers

- **PCs and laptops (x86_64)** with UEFI firmware. Install AppMageOS on its
  own drive, or next to Windows or Linux.
- **Secure Boot**: turn it off, or enroll AppMageOS's key and keep it on. See
  [Secure Boot and AppMageOS](../getting-started/secure-boot.md).
- **Encryption** needs a working security chip (TPM). Without one, AppMageOS
  installs without encryption, and the installer says so.
- **ARM devices** (such as Raspberry Pi or Apple computers) are not supported
  yet. They come in a later release.

## Virtual machines

- **QEMU / KVM** is what AppMageOS is built and checked on. It is the best
  choice for trying it in a virtual machine.
- **VirtualBox** works for trying AppMageOS. **VMware** has not been tested.
  See [Running in a Virtual Machine](../getting-started/running-in-a-vm.md).

## Apps from other systems

- **Android apps** need at least 8 GB of memory, and only one person at a
  time can run Android on a computer.
- **Windows apps** run through Wine. Apps that need Windows drivers don't work
  there. For those, you can try a virtual machine made in Machines from your
  own Windows installer file; a complete Windows installation hasn't been
  checked yet.
