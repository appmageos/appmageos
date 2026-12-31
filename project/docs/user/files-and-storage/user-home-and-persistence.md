---
title: Home folders and app storage
description: Learn which files persist and what this computer's encryption protects.
guide: user
version: 0.4.0
last_updated: 2026-12-29
maturity: preview
---

# Home folders and app storage

The operating system runs from a read-only image. Your documents and installed apps use separate writable storage.

| Location | What it contains |
|---|---|
| `/home/<user>` | Your home folder: personal files such as Documents and Pictures, and since 0.3 your app settings and app data (`~/.config`, `~/.local/share`, `~/.local/state`) |
| `/var/lib/appmage/users/<uid>/` | Software that stays outside the home: Flatpak apps (their data is in `~/.var/app`), Android data and app shortcuts |
| `/var/lib/appmage/containers/<user>` | Linux and Wine Box storage, including each Box's home |
| `/var/cache/appmage/users/<uid>` | Your app and browser caches. They are kept across restarts, trimmed automatically, and never backed up |
| `/var/lib/appmage/app-content/` | A restricted system location that keeps apps and themes from the AppMageOS store once for all accounts. Settings and data stay private to each person. Flatpak, Android and Windows apps and Boxes are separate for each account |

The complete list, for developers: [where things live](../../architecture/design/subsystems/storage/user-home-persistence.md#0-where-things-live-the-one-table).

**Encryption covers the whole computer, not single home folders.** On a computer installed with **Encrypt this computer** turned on, everything you keep is encrypted together: every home folder, your app settings and data (chats, mail, the Assistant's history, projects, passwords), app caches, Flatpak apps, Android data, Linux and Wine Box storage and virtual machines. A computer without a security chip, one where encryption was turned off at install, a portable USB install and computers installed with AppMageOS 0.2 are not encrypted: someone with the drive could read these files. Settings › Security shows which applies. See [User Accounts](../security-and-identity/user-accounts.md).

**Space.** All home folders share the drive's free space. An administrator can set a home folder limit for a person in Settings › Users.

**Moving to 0.3.** At your first sign-in after updating to 0.3, your app settings and data move from `/var` into your home. This happens once. If your home is too full, or the move cannot finish, your apps keep using the old location and the desktop shows a warning. The old copy is kept, readable only by the system, until your next sign-in, and is then deleted.

## Why `/home` shows two folders for one person

A person called `alex` has `/home/alex` and, beside it, `/home/alex.homedir`. They are not two copies.

- `/home/alex.homedir` is where the files are stored on the drive.
- `/home/alex` is that same folder, opened under its usual name when Alex signs in, and closed at sign-out.

A file saved in `/home/alex` is written straight into `/home/alex.homedir`. It takes up space once, and nothing is
copied or synchronized. It is similar to a symbolic link, but it is a mount: programs only see an ordinary folder
called `/home/alex`. `~`, `$HOME` and `cd` go there, so scripts and programs work as on any Linux.

- **Never delete, rename or move `/home/alex.homedir`.** Alex's files would be gone, not a copy of them.
- While Alex is signed out, `/home/alex` can be empty or missing. The files are safe in `/home/alex.homedir`.
- Always use `/home/alex` or `~` in scripts and settings, never the `.homedir` name.
- To remove a person, use Settings › Users.

The accounts are managed by `systemd-homed`, which keeps the account's details in the same folder as its files, in a
hidden file called `.identity`. Leave that file as it is.

## Boxes and your home folder

Sharing a home folder with a Box lets its programs read or change files according to the grant while you are signed in. If an app copies a document into the Box, that copy has the Box’s storage protection. Removing the grant does not erase copies.

Review [shared folders in Machines](../apps/machines/usage.md). Before deleting a Box, save anything you need from its private storage. A backup of your home folder alone does not include the Box home.
