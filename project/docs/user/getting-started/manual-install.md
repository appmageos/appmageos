---
title: "Step 6: Install AppMageOS on Your Computer"
description: Install AppMageOS on a computer's internal drive — on its own, alongside Windows or Linux, or over an existing AppMageOS.
guide: user
category: installation
version: 0.4.0
last_updated: 2026-12-29
maturity: implemented
---

# Install AppMageOS on Your Computer

The installer offers four ways to put AppMageOS on a computer's internal
drive. Pick the one that matches the machine in front of you:

| You want to… | Choose | What happens to the drive |
|---|---|---|
| Give the whole drive to AppMageOS | **Erase & install** | Everything on it is deleted |
| Keep Windows or another Linux and choose at startup | **Install alongside** | Your other system is kept; AppMageOS gets its own new partitions |
| Decide about each partition | **Choose partitions yourself** | Only what you choose changes; everything else is kept |
| Refresh a computer that already runs AppMageOS | **Reinstall** | You choose: keep your files and apps, or start clean |

All of them end the same way: a computer that starts AppMageOS from its own
drive, and that keeps itself up to date from then on (see
[System Updates](../settings/system-updates.md)).

## Before you start

- **Back up anything that matters.** Installing changes the partitions on
  your drive. AppMageOS checks every step before it writes, but a power cut
  or a failing disk can still cost data — and a backup costs you very little.
- **Plug in a laptop.** A full install takes several minutes.
- **Sort out Secure Boot.** AppMageOS signs its own boot files, but most
  PCs only trust Microsoft's key out of the box. Enroll AppMageOS's key
  and keep Secure Boot on (recommended), or turn it off. Both are explained in
  [Secure Boot and AppMageOS](secure-boot.md).
- **Check the space.** Erase & install needs a drive of at least 40 GB.
  Installing alongside needs about 40 GB of free or freeable space for
  AppMageOS, and leaves at least 20 GB for your existing system. About half
  of that is two 10 GB system slots: one runs AppMageOS, the other receives
  the next update. The slots are reserved, not filled: the installer writes
  only the system itself, so installing takes minutes. Plan
  on 64 GB or more if you want room for several accounts, apps, Android or
  Windows programs (see [How the space is
  used](system-requirements.md#how-the-space-is-used)).

## Start the installer

Boot from your AppMageOS USB drive (see
[Download & Verify](./download-and-verify.md) if you haven't made one). You
arrive at a working AppMageOS desktop with the installer open in front of
it — nothing has been written anywhere yet.

Choose **Continue**, set your language, keyboard and network, then pick
**Install AppMageOS**. Three steps follow: **How to install**, **Your account**
and **Review**. Nothing is written before you confirm at the end.

The installer looks at what's already on each drive and offers only the choices
that make sense for it.

### Encrypting this computer

On a computer with a security chip the Review step shows **Encrypt this
computer**. The step shows whether it is on, and you can change it there. An
encrypted drive opens by itself at every start; you never type an extra
password. Before it encrypts a drive, the installer shows your **recovery key**: print it or save it to another
USB drive, because the computer asks for it if it ever can't unlock its
drive at startup (for example after a repair).
Administrators can see it again later in Settings › Security. On a computer
without a security chip the installer says it won't encrypt the drive and
asks nothing. See [User Accounts](../security-and-identity/user-accounts.md).

## Erase & install

The simplest path: the selected drive is wiped and AppMageOS takes all of it.

1. Select the drive. The installer shows each drive's model and size so you
   can be certain you've picked the right one.
2. Choose to erase it, create your account and read **Review**.
3. Select **Install now**. The installer names the drive once more. Confirm with
   **Erase and install** and wait for it to finish.
4. Select **Restart now**, and remove the USB drive once the screen goes
   blank.

## Install alongside Windows or Linux

AppMageOS can share a drive with the system you already have. It never
touches that system's files: it uses free space that's already there, or makes
room by shrinking one of its partitions, then adds its own.

1. Select the drive that holds your current system and choose
   **Install alongside**.
2. Drag the slider to decide how much space AppMageOS gets. The installer
   offers only sizes that fit and won't let you leave your existing system with
   less than 20 GB. When that system's partition has to become smaller, it says
   to what size.
3. Create your account and read **Review**. Select **Install now** and confirm
   with **Install**.
4. Restart and remove the USB drive.

From then on, each time the computer starts you'll see a menu for ten
seconds where you can choose AppMageOS or your other system.

If **Install alongside** is greyed out, the card says why, for example because
the other system is hibernated, and what to do. Do it, then choose **Check
again**. See [If another system stops the
installation](../apps/installer/usage.md#if-another-system-stops-the-installation).

### If you're coming from Windows

Windows needs a little preparation, because AppMageOS can only resize a
drive that Windows has fully closed.

- **Turn off BitLocker or Device Encryption first.** An encrypted partition
  can't be shrunk. In Windows, open *Settings → Privacy & security → Device
  encryption* (or *Manage BitLocker*) and turn it off, then wait for
  decryption to finish. Keep your recovery key at hand either way: changing
  Secure Boot settings on an encrypted machine makes Windows ask for it.
- **Shut Windows down completely.** Fast Startup leaves the drive
  half-closed. Hold <kbd>Shift</kbd> while choosing *Shut down*, or turn
  Fast Startup off under *Control Panel → Power Options*. The installer
  checks this before it changes the drive, and changes nothing if
  Windows isn't fully shut down.
- **If Windows stays encrypted**, you can still install into free space or
  other partitions with *Choose partitions yourself*. The installer can't
  look into an encrypted Windows, so it asks you to confirm that you held
  Shift and shut it down completely.
- If the installer reports that **Windows' filesystem needs to be
  repaired**, start Windows, run `chkdsk /f` from an administrator command
  prompt, restart Windows twice, then try again.

A partition that uses LVM can only be erased, not kept. Next to an encrypted
Linux, the installer asks you to confirm that you shut that system down.

## Choose partitions yourself

This lists the partitions and free space of a drive. Everything starts as
**Keep**. Choose **Use for AppMageOS** for the space it may take. The page says
how much is still missing, and **Review** lists what is erased, what stays and
what is made. The [Installer guide](../apps/installer/usage.md#the-three-steps)
has the details.

## Reinstall over an existing AppMageOS

If the selected drive already holds AppMageOS, the installer offers to
reinstall it. Only the system itself is replaced; you choose what happens
to everything else:

- **Keep existing data** — your account, files, settings and installed apps
  stay exactly as they are. Use this to repair a system that won't start
  properly. If the drive is encrypted, the installer asks for its recovery
  key instead of your password: "This drive is encrypted. Enter its recovery
  key to keep your files."
- **Reset everything** — your files, settings and installed apps are
  permanently erased, and you start fresh with the account you just created.
  On an encrypted drive the old recovery key stops working and you get a new
  one.

Either way, the boot menu entry for AppMageOS is set up again.

## After installing

The first start takes you to the sign-in screen with the account you
created. From there, see [First Login & Orientation](./first-login.md).

If the computer starts your old system, or the firmware's own boot screen,
instead of AppMageOS: open the firmware's boot menu and choose the drive
you installed to. Check that Secure Boot is off, or that AppMageOS's key is
enrolled (see [Secure Boot and AppMageOS](secure-boot.md)). Still stuck? See
[Troubleshooting](../troubleshooting/index.md).
