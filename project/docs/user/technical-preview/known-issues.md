---
title: Known Issues & Workarounds
description: What doesn't work yet in AppMageOS 0.4, and what to do instead.
guide: user
version: 0.4.0
last_updated: 2026-12-29
maturity: implemented
---

# Known Issues & Workarounds

What doesn't work yet in AppMageOS 0.4, and what to do instead. The
[release notes](../release-notes.md) list the most important limits in short.

## Before you install or update

### Updating with a second AppMageOS drive connected

Before you update from 0.3, unplug every other USB stick or drive that has
AppMageOS on it, also the stick you installed from. With one connected, 0.3 can
choose the wrong drive for the update. From 0.4 on this doesn't matter any more.

### A 0.2 computer cannot update

Releases since 0.3 are signed with new keys, and 0.2 only trusts the old ones.
Back up your files, then install 0.4 from a new download. Your AppMage Account
stays as it is: sign in during setup and the computer joins it again.

### Secure Boot stops the USB drive from starting

Most PCs only trust Microsoft's keys. Turn Secure Boot off, or enroll
AppMageOS's key and keep it on. See
[Secure Boot and AppMageOS](../getting-started/secure-boot.md).

### Only 64-bit Intel and AMD computers

ARM devices are not supported yet. They come in a later release.

## Encryption and the recovery key

The installer's **Review** step shows whether encryption is on, and you can
change it there. An encrypted drive opens by itself at startup. On some
computers the security chip doesn't always do that, and then only the recovery
key opens the drive. Write down or print the key the installer shows, and keep
it away from this computer. Administrators can see it again in
**Settings › Security**. Saving it to your AppMage Account comes in a later
release.

## The Assistant

### Its control of the apps isn't fully checked

The Assistant can make mistakes, and its control of the built-in apps isn't
fully checked yet. Look at important changes it makes, such as a sent message or
a changed setting. Use **Assisted** mode if you want it to ask before every
change. See [The Assistant](../ai-and-automation/assistant.md).

### The voice on this computer speaks only English

The voice that runs on this computer is off until you turn it on in
**Settings › AI Agent › Voice on this computer**. For other languages, use an
online voice.

## Office

- Office can't show or edit presentations.
- `.doc` and `.odt` files open in another app, such as LibreOffice, which App
  Center offers.
- PDFs with a password can't be opened.
- Some parts of a Word document can't be kept. Office says which before it
  saves.

See [What Office can open and save](../apps/office/usage.md#what-office-can-open-and-save).

## Accounts, network and devices

- **Microsoft accounts** can be connected in Settings, but this wasn't tried
  with a real mailbox yet. A work or school account usually needs its
  administrator's permission first.
- **A phone's hotspot** isn't recognised as a metered network. Turn off
  automatic app updates and backups while your data is limited.
- There is no VPN, no Wi-Fi hotspot, and no company or university Wi-Fi with a
  user name yet.
- Chinese, Japanese and Korean can't be typed yet.
- Encrypted USB sticks don't open in Files.

## Private network (mesh)

Some firewall options for the private network, such as sharing your local
network or using a computer as an internet gateway, are gone for now. They
return in a later release.

## Apps in Boxes

### Sound, microphone and camera in Boxes

Boxes can play sound. The microphone and the camera are off until you allow them
for a Box; see [Sound and microphone](../apps/machines/usage.md#sound-and-microphone).
These limits remain:

- Linux and Windows apps that open the camera directly, without asking the
  desktop for it, don't get a picture.
- Sound in Android can stop. Recording and the camera in Android haven't been
  checked on many computers.

For an important call or recording, use an app outside a Box.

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

Windows apps run through Wine, and not every program works there. For one that
needs real Windows, Machines can make a virtual machine from your own Windows
installer file (`.iso`). We haven't checked a complete Windows installation
there yet. See
[What this computer can give a virtual machine](../apps/machines/usage.md#what-this-computer-can-give-a-virtual-machine).

## Other known issues

- **NVIDIA graphics cards** run with the open driver that is part of AppMageOS.
  NVIDIA's own driver isn't included.
- **Android apps made only for ARM** can run slowly on computers with little
  power.
- **Every account downloads its own Flatpak apps.** The first ones need more
  space than the apps themselves, because they bring shared parts of up to about
  2 GB. A second account on the same computer downloads those parts again.
- **Installed store apps need more memory while open.** Each has a page process
  of its own, so one that hangs leaves the others alone.
- **Screen recordings can flicker** after the screen turned off. Keep the screen
  on while you record.
