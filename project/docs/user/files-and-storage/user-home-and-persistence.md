---
title: Home folders and app storage
description: Learn which files persist and what this computer's encryption protects.
guide: user
version: 0.3.0
last_updated: 2026-12-17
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
| `/var/lib/appmage/app-content/` | A restricted system location that stores eligible verified app content once for every account. In 0.3 this sharing is off: every app is installed separately for each person |

The complete list, for developers: [where things live](../../architecture/design/subsystems/storage/user-home-persistence.md#0-where-things-live-the-one-table).

**Encryption covers the whole computer, not single home folders.** On a computer installed with **Encrypt this computer** turned on, everything you keep is encrypted together: every home folder, your app settings and data (chats, mail, the Assistant's history, projects, passwords), app caches, Flatpak apps, Android data, Linux and Wine Box storage and virtual machines. A computer without a security chip, one where encryption was turned off at install, a portable USB install and computers installed with AppMageOS 0.2 are not encrypted: someone with the drive could read these files. Settings › Security shows which applies. See [User Accounts](../security-and-identity/user-accounts.md).

**Space.** All home folders share the drive's free space. An administrator can set a home folder limit for a person in Settings › Users.

**Moving to 0.3.** At your first sign-in after updating to 0.3, your app settings and data move from `/var` into your home. This happens once. If your home is too full, or the move cannot finish, your apps keep using the old location and the desktop shows a warning. The old copy is kept, readable only by the system, until your next sign-in, and is then deleted.

Sharing a home folder with a Box lets its programs read or change files according to the grant while you are signed in. If an app copies a document into the Box, that copy has the Box’s storage protection. Removing the grant does not erase copies.

Review [shared folders in Machines](../apps/machines/usage.md). Before deleting a Box, save anything you need from its private storage. A backup of your home folder alone does not include the Box home.
