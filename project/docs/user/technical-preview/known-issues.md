---
title: Known Issues & Workarounds
description: What doesn't work yet in AppMageOS 0.3, and what to do instead.
guide: user
version: 0.3.0
last_updated: 2026-12-19
maturity: implemented
---

# Known Issues & Workarounds

What doesn't work yet in AppMageOS 0.3, and what to do instead. The
[release notes](../release-notes.md) list the same limits in short.

## Before you install

### A 0.2 computer cannot update to 0.3

0.3 is signed with new keys, and 0.2 only trusts the old ones. Back up your
files, then install 0.3 from a new download. Your AppMage Account stays as it
is: sign in during setup and the computer joins it again. Updates after 0.3
use the new keys, so this won't happen again.

### Secure Boot stops the USB drive from starting

Most PCs only trust Microsoft's keys. Turn Secure Boot off, or enroll
AppMageOS's key and keep it on. See
[Secure Boot and AppMageOS](../getting-started/secure-boot.md).

### Only 64-bit Intel and AMD computers

ARM devices are not supported yet. They come in a later release.

## Encryption is off by default

On some computers the security chip doesn't always unlock the drive at
startup. Then only the recovery key opens it. That is why encryption is off
unless you turn it on in the installer's **Review** step. If you turn it on,
write down or print the recovery key the installer shows, and keep it
somewhere safe. Administrators can see it again in **Settings › Security**.
Saving it to your AppMage Account comes in a later release.

## The Assistant

The Assistant's control of each built-in app has not yet been fully checked
on an installed computer: 2 of 27 built-in apps passed that check for 0.3.0.
Check important changes the Assistant makes, such as a sent message or a
changed setting. Use **Assisted** mode if you want it to ask before every
change. See [The Assistant](../ai-and-automation/assistant.md).

## Private network (mesh)

Some firewall options for the private network, such as sharing your local
network or using a computer as an internet gateway, are gone for now. They
return in a later release.

## Apps in Boxes

### Sound, microphone and camera in Boxes

Ubuntu, Arch and Wine Boxes lack audio playback, microphone and camera integration in 0.3. Android audio can time out. Microphone recording and camera capture in Android remain unverified. For calls or recording, use a host app with working device access.

### An Android window closes or returns to Android home

Android graphics can restart unexpectedly. Unsaved work in Android apps
may be lost. Try reopening the app from Launcher. If Android remains
unresponsive, save work in other Android apps first, then stop and start
the Android Box in Machines. Stopping the Box closes all its apps.

### Android pastes older text

The clipboard can retain earlier text if the desktop selection changes while an Android window stays focused. Bring the source window forward, copy the text again, then switch to the destination and paste. Check the result before sending or saving it. This can also affect copies from Android to desktop apps.

### Only one person can run Android at a time

Android runs for one person at a time on a computer. Another person on the
same computer has to wait until the first one stops their Android Box.

### Windows apps that need more than Wine

Windows apps run through Wine. A full Windows virtual machine, for apps that
need more, is planned.

## Other known issues

1. **NVIDIA Proprietary Drivers**: Wayland explicit sync with proprietary NVIDIA drivers may require kernel parameter `nvidia-drm.modeset=1`.
2. **ARM Translation**: ARM64 Android APKs may experience reduced framerates on low-spec x86_64 host CPUs.
3. **Flatpak runtimes are not shared between user accounts**: App Center installs Flatpak apps and their runtimes with `--user` scope, so each local account pays the full cost of any shared runtime it needs (e.g. `org.gnome.Platform` at ~1.8GB) independently rather than sharing one system-wide copy. On a single-user machine this just means the first few Flatpak installs use more disk than the apps themselves suggest — most of it is runtime dependencies, not app payload. On a machine with multiple local accounts, each account installing Flatpak apps will duplicate these runtimes rather than sharing them. A system-wide pre-seed was considered but rejected for now, since it would add several GB to every published image whether or not Flatpak is ever used.

