---
title: User Accounts & systemd-homed
description: User accounts, shared home folder space, this computer's encryption and its recovery key.
guide: user
version: 0.1.0
last_updated: 2026-12-25
maturity: preview
---

# User Accounts & systemd-homed

User accounts, home folders, this computer's encryption and its recovery key.

## Home folders

User accounts in AppMageOS are managed via `systemd-homed`. Each person has their own home folder, which only they can open while AppMageOS is running. Every home folder shares the free space on the drive: none has a fixed size, nothing is set aside for anyone, and a home never stops someone signing in because it is full. This covers the person you create when you install AppMageOS (or set up a portable USB drive), accounts an administrator adds in Settings › Users, and accounts made with `os-cfg user create`. The installer creates the first home while you are there, so your password is never stored on the disk. If it cannot be created, the installation stops and tells you.

`/home` shows a second folder for each person, ending in `.homedir`. It is where the files are stored, and must never be deleted: see [Why `/home` shows two folders for one person](../files-and-storage/user-home-and-persistence.md#why-home-shows-two-folders-for-one-person).

An administrator can give one person a **Home folder limit** in Settings › Users. Limits are off unless an administrator turns one on. Home folders made on AppMageOS 0.2 stay as they were.

Administrators and the system itself can read every home folder while the computer runs. That is the same on other desktop systems with drive encryption.

## This computer's encryption

When you install AppMageOS on a computer with a security chip, the installer offers **Encrypt this computer** on the Review step. The step shows whether it is on, and you can change it there. Keep the recovery key it shows you before installing. Everything you keep on an encrypted computer is locked to its security chip. It opens by itself when the computer starts, so there is no extra password at startup. If encryption is off, your files won't be encrypted, and anyone who takes the drive out of this computer can read them.

A computer without a security chip is not encrypted, and the installer says so instead of asking. A portable USB install is never encrypted. Settings › Security shows which case applies.

## The recovery key

An encrypted computer has one **recovery key**: 64 letters and numbers in 8 groups. If this computer can't unlock its drive at startup (for example after a firmware update or a repair), it asks for this key, in your language. Type it to start as usual; automatic unlock is then set up again by itself.

The installer shows the key on the Review step (**Show recovery key**). You can print it, save it to a USB drive or scan its QR code; it is never put on the clipboard. Keep a copy somewhere other than this computer. If both the security chip and the key are lost, the files on this computer cannot be recovered.

**Seeing it again.** Only administrators can see the recovery key. In Settings › Security, an administrator chooses **Show recovery key** and confirms with an administrator password. **Make a new recovery key** replaces it, and the old key stops working. If Settings says that the key may have changed, choose **Show recovery key** and write down the key it shows.

The key is never written to a log or sent to the Assistant, and the Assistant cannot show or change it.

## Forgotten passwords

An administrator can set a new password for anyone else in Settings › Users.

An **administrator who forgot their own password** chooses their account on the sign-in screen, then **Forgot password?**, and types this computer's recovery key and a new password. Repeated wrong keys are slowed down. If it says that your new password may already be set, try to sign in with it before you reset it again. This works only for administrator accounts and only on an encrypted computer. On a computer that isn't encrypted, another administrator sets the password, or you reinstall and keep your files.

## If the computer is reported lost

When an account administrator reports this computer lost in the AppMage Account portal, every session locks. An encrypted computer also stops unlocking by itself and turns off after a one-minute notice ("This computer was reported lost. It will turn off in one minute."), so the next start needs the recovery key. Afterwards an administrator can choose **Turn automatic unlock back on** in Settings › Security. A computer that isn't encrypted only locks its sessions.

## What is and isn't covered

See [Home folders and app storage](../files-and-storage/user-home-and-persistence.md) for what encryption covers on this computer.
