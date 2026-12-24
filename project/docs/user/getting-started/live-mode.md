---
title: "Try It Live"
description: Booting and exploring AppMageOS in read-only live mode without modifying local disks.
guide: user
version: 0.2.0
last_updated: 2026-12-21
maturity: implemented
---

# Live Boot Mode

Booting and exploring AppMageOS in read-only live mode without modifying local disks.



## Open Live Mode

Boot from the AppMageOS image — either a physical machine booted from a USB
drive you've written the image to (see
[Writing the Image to a USB Drive](./download-and-verify.md#step-4-write-the-image-to-a-usb-drive)
if you haven't done that yet), or a VM with the image attached directly (see
[Running in a Virtual Machine](./running-in-a-vm.md)). Either way, you
arrive at the AppMageOS desktop with the installer open. Select **Close**
and you're in live mode — nothing on any drive is touched.

## Using Live Mode

Live mode executes directly from the disk-backed immutable EROFS root. Its
writable `/var`, `/etc`, and live home state are temporary, so an unconfigured
Try session resets on reboot without copying the OS root into memory.

### Live Mode Capabilities

- **Desktop Shell**: Full access to Application Launcher, Top Panel, Dock, Workspaces, and Quick Settings.
- **Apps**: every built-in app — Files, Browser, Mail, Contacts, Calendar, Office, Media, Photos, Terminal and more — and the App Center.
- **Your language**: switch to Spanish, Arabic, Tamil or Hindi in **Settings → Language & Region** to see the whole system translated.
- **Hardware Audit**: Open **Settings → Hardware** to audit your system GPU, Wi-Fi card, Bluetooth adapter, and audio devices.

## Storage in Live Mode

| Storage Location | Volatility | Persistence |
|---|---|---|
| **System Root (`/`)** | Read-Only EROFS | Immutable |
| **Temporary Files (`/tmp`)** | Volatile RAM (tmpfs) | Erased on reboot |
| **External USB Drives** | Mounted read/write | Persistent on external drive |

## Tips

> **Tip:** Ready to keep it? Open **Install AppMageOS** from the Application Launcher to make the USB drive portable or install on a computer. Updates aren't offered in live mode, because nothing is kept between restarts.

For a short overview of trying AppMageOS this way, see
[Try Linux from a USB stick without installing](https://os.appmage.online/try-linux-from-usb).
