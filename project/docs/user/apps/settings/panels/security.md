---
title: Security & Antivirus Settings
description: Scanning files for malware, what a scan's result means, virus signatures, and files in quarantine.
guide: user
category: settings
version: 0.4.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/security.md by just agent-catalogue. Edit that source, not this publication input. -->


# Security & Antivirus Settings

Open **Settings → Security & Antivirus**. An administrator can use this page.

## Scan files

**Scan** checks the files you choose for known malware: Downloads and the
Desktop, your whole home folder, the system's writable data, or one folder.
You can go on working, and cancel the scan at any time. Your
Assistant can run a scan for you too.

## What the result means

- **No threats detected!** Files were checked and none was left out.
- **… threat(s) detected!** The files with a threat are listed.
- **Not everything could be checked.** Some files were left out, so nobody
  knows whether they are safe. Below it stands how many and why: this account
  may not read them, they are too large or packed too deeply, checking them
  took too long, or the scanner had a problem. When nothing could be checked
  at all, for example because no virus signatures are installed yet, that is
  what it says.
- **There was no file to check.** The folder is empty.

The notification and the Assistant use the same words.

## Virus signatures

A scan finds what its signatures describe. The label at the top is **Ready** or **Active** only while
the scanner works and the signatures are at most a week old. After that it says **Signatures out of date**: a scan still runs, but may miss newer malware.
**Update Signatures Now** gets the newest ones, which needs an internet connection, and says when that
did not work.

When they update by themselves depends on what the computer runs from:

- **Installed on the computer:** several times a day, starting shortly after the computer starts.
- **AppMageOS on a USB drive with a personal area:** also regularly, but not in the first 15 minutes and only
  while enough memory is free.
- **Live session without a personal area:** not by themselves, to save memory. Update them here before you
  scan. What you download is gone when the session ends.

## Quarantine

Restored backup files in which a threat was found are locked away here. You
can delete them or release them.

## This computer's encryption

An encrypted drive unlocks by itself when the computer starts, with the help of the computer's
security chip. If the chip doesn't answer in time, the computer asks for the recovery key instead.
This page then says **This computer's security chip didn't answer**. Nothing is lost: the drive
unlocks by itself again as soon as the chip answers, usually at the next start.
