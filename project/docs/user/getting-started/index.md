---
title: Getting Started
description: Choose how to run AppMageOS — try it, carry it on a USB drive, or install it — and get to your first sign-in.
guide: user
category: installation
version: 0.4.0
last_updated: 2026-12-29
maturity: implemented
---

# Getting Started

Every way of running AppMageOS starts from the same USB drive. Make one,
boot from it, and you're already using AppMageOS — then decide how far to
take it.

> [!IMPORTANT]
> **Does your computer use Secure Boot?** Most PCs do. The AppMageOS USB
> drive may not start until you enroll AppMageOS's key (recommended when you
> install) or turn Secure Boot off (quicker for a trial). Read [**Secure Boot and AppMageOS**](secure-boot.md)
> before you start from the USB drive.

> [!NOTE]
> **Already on 0.3?** Open **Settings › Updates** instead of installing again.
> First unplug every other drive that has AppMageOS on it; see
> [Known Issues](../technical-preview/known-issues.md#updating-with-a-second-appmageos-drive-connected).
> A 0.2 computer cannot update: back up your files and install 0.4 from a new
> download.

## Choose your path

| You want to… | Go with |
|---|---|
| Look around without changing anything | [Try It Live](live-mode.md) |
| Run it inside your current system | [A Virtual Machine](running-in-a-vm.md) |
| Carry your own AppMageOS on a USB drive, files and all | [Portable USB](persistent-usb.md) |
| Make it the system on your computer — alone, or alongside Windows or Linux | [Install on Your Computer](manual-install.md) |

Trying it live, running it in a VM and making a portable USB never touch
your computer's internal drive. Installing does, and the installer shows you
exactly what will change before it writes anything.

## Step by step

1. [**System Requirements**](system-requirements.md) — make sure your
   computer (or VM) is up to it.
2. [**Download & Verify**](download-and-verify.md) — get the image, check
   it's genuine, and write it to a USB drive.
3. [**Secure Boot and AppMageOS**](secure-boot.md) — enroll AppMageOS's key
   (recommended), or turn Secure Boot off for a quick trial.
4. Pick your path from the table above: [Try It Live](live-mode.md) is the
   easiest first step.
5. [**First Boot**](first-boot.md) — what you see when AppMageOS starts from
   the USB drive.
6. [**First Login & Orientation**](first-login.md) — signing in and finding
   your way around the desktop.

Once AppMageOS is installed or running from a portable USB, it keeps itself
up to date — see [System Updates](../settings/system-updates.md).

> [!NOTE]
> Since 0.3 the installer has no **Set up with a code** option. Sign in to
> your AppMage Account on the installer's first screen instead, and the
> computer joins your account.
