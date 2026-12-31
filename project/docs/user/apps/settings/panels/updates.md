---
title: System Updates
description: How AppMageOS updates itself, what you control, and what happens if an update goes wrong.
guide: user
category: settings
version: 0.2.0
last_updated: 2026-12-23
maturity: implemented
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/updates.md by just agent-catalogue. Edit that source, not this publication input. -->


# System Updates

AppMageOS keeps two copies of the system on your drive. One is the system
you're using; the other is where the next version is prepared. An update is
downloaded and checked in the background while you keep working, and only
takes effect when you restart. If the new version doesn't start properly, your
computer goes back to the one you had — automatically.

Updates are open in **Settings → System → Updates**. They're available once
AppMageOS is installed on a drive or a USB stick you keep using; a live
session that saves nothing can't receive them.

## What happens on its own

Out of the box, AppMageOS checks for a new version about once a day and shows
a notification when one is available. It doesn't download on its own
unless you turn that on, and it never restarts by itself.

| Setting | Default | What it does |
|---|---|---|
| **Check for updates automatically** | On | Looks for a newer release once a day. Nothing is downloaded. |
| **Notify me when updates are available** | On | Shows a notification when a new version is out. |
| **Download updates automatically** | Off | Downloads and prepares updates in the background. |
| **Download over metered connections** | Off | Lets automatic downloads start on a network known to be metered. AppMageOS can't tell yet that a phone hotspot is one, so downloads start there too. **Download update** always works. |

## Installing an update

1. Select **Check for updates**. If a new version is available, its version
   number and download size are shown.
2. Select **Download update**. Only the parts of the system that changed are
   downloaded, so updates are usually much smaller than a full image.
3. When the update has been downloaded and verified, you'll see **Ready to
   restart**. Finish what you're doing and select **Restart now**.

Downloading and cancelling an update need an administrator of the computer.
**Restart now** works for anyone who is alone on it. When someone else is signed
in, an administrator is asked, because everybody's work ends with a restart.

You can **Cancel** at any time before the restart. Your current system is
never changed while an update is being prepared.

## If something goes wrong

AppMageOS is built so that an update can't leave you with a computer that
won't start:

- **Every update is signed and verified.** An update that doesn't carry
  AppMageOS's signature, or that arrives damaged, is refused before anything
  is written.
- **A lost connection is not a failure.** If your network drops during a
  download, the update waits for it to come back and carries on from where
  it stopped, without starting over.
- **A failed start rolls back.** If the new version doesn't finish starting,
  the next restart brings back the version you had, and **Update history**
  shows it as **Reverted**.
- **Older versions are never offered again.** Once your computer has seen a
  newer release, it won't accept an older one in its place.

Your files, settings and installed apps live separately from the system, so
they're kept through every update — and through a rollback.

## Update history

**Update history** lists every update with its version and outcome —
**Installed**, **Cancelled**, **Failed** or **Reverted** — so you can always
see what your computer is running and how it got there.

If the state of updates, the settings or the history can't be read, the page says
so and tries again. It never shows that as "up to date".
