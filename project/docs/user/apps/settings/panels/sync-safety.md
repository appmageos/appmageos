---
title: How sync keeps your data safe
description: How Sync across your computers locks your data with your own key, what the AppMage service can and can't see, how a new computer is unlocked, and what syncs.
guide: user
category: settings
version: 0.3.0
last_updated: 2026-12-26
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/sync-safety.md by just agent-catalogue. Edit that source, not this publication input. -->


# How sync keeps your data safe

**Sync across your computers** (Settings › Online Accounts) brings your
settings, bookmarks, apps, Wi-Fi and online accounts to every computer where
you sign in to your AppMage Account. This page explains how it protects
them. For setting it up, see [AppMage Account](appmage-account.md).

## Locked on your computer, with your own key

- Before anything leaves your computer, it is locked (encrypted) with
  **AES-256-GCM** using a key that only your devices hold. The first computer
  that turns sync on makes the key and keeps it in your keyring.
- The AppMage service stores only the locked data. It can see how big each
  piece is, when it changed, category names (such as "bookmarks" or
  "settings-keyboard") and the names of your devices. It can't see what's
  inside: not your bookmarks, your settings, your Wi-Fi passwords or your
  account passwords.
- AppMage Link on the web shows you the outline (which devices sync, how much
  space it uses, when it last synced), never the contents. Only a device you
  approved can read your data.

## How a new computer gets the key

When you turn sync on on a new computer, Settings offers two ways:

1. **Approve on another device.** On a computer that already syncs, or the
   AppMage Link app on your phone once it's approved, allow the new computer when
   both show the **same six-digit code**. Compare the code before you allow:
   it is what proves the request really came from your new computer.
2. **Use your recovery code.** Type the recovery code on the new computer. No
   other device needed.

The key is handed over sealed for that one device. It never passes through
the AppMage service in a form the service could open.

## Save your recovery code

When you first turn sync on, Settings shows your **recovery code** once, with
**Copy** and **Print**. Keep it somewhere safe, away from your computer: on
paper or in a password manager. Copying it doesn't put it in clipboard
history or send it to your other computers. Later, **Show recovery code**
asks for your password.

**If you lose every device that syncs and your recovery code, your synced
data can't be recovered.** We can't unlock it for you. Your computer and your
files aren't affected, and you can start sync over (**Clear synced data**),
which makes a new key.

## We can't unlock it

Your key never reaches us, so we can't read your synced data, and neither can
anyone who breaks into the service. To be honest about the limits:

- We make the software that does the locking. Updates are signed, and the
  source is public from release 0.3, so anyone can check what it does.
- No passphrase is needed. Some browsers, such as Chrome, are end-to-end
  encrypted only if you set a separate sync passphrase. AppMage sync is
  end-to-end encrypted by default.

## Google and Microsoft: one tap on each computer

Accounts that use a password or an app password (such as IMAP mail) sync
locked and work right away. Google and Microsoft accounts sign in through
their own page, and the sign-in they give a computer (its token) never leaves
that computer. On a new computer they show **Tap to finish signing in**, and
you approve once there. This way each computer has its own sign-in, which you
can revoke on its own, and a copy of your synced data can't sign anyone in.
A Microsoft account of work or school may need the approval of the organization's
administrator first.

## What syncs and what doesn't

You choose the categories when you turn sync on, and you can change them
later.

| Syncs (if you choose it) | Off until you turn it on | Never syncs |
| --- | --- | --- |
| Bookmarks and open tabs | Browser history (last 90 days) | Files |
| Appearance, keyboard shortcuts, desktop, accessibility, notifications, language | Copied text (text only, a few minutes) | Display, sound, power, network settings |
| Apps from the Store (which apps, not their data) | | Enterprise (802.1X) Wi-Fi |
| Wi-Fi networks you joined with a password | | WhatsApp and other device-linked sign-ins |
| Online accounts | | Google and Microsoft sign-in tokens |

- **Apps** are offered on a new computer, or installed automatically if you
  choose. An app that asks for permissions still asks you.
- **Wi-Fi** networks are offered too, or joined automatically if you choose.
  Hidden networks are never joined automatically.

**Files don't go through sync.** Your files follow you through the cloud
storage you link in Online Accounts (storage accounts and Cloud Drives), not
through this sync.

## When you sign in with another account

Sync turns itself off, so that your things don't go into that account without
your asking. A notification and the sync page say so. Turn sync on if you want
them there: you choose what syncs, as at the first time. It also stays off when
you go back to your earlier account, until you turn it on.

## What gets deleted

Sync deletes something on your other computers only when you delete it: when
you delete a bookmark, uninstall an app, forget a network or remove an account.
If a computer loses its list, for example because its disk is full or a file is
damaged, nothing is deleted. Your data comes back to it from your account.

- An app you uninstall leaves your list. It stays on your other computers.
- What you delete while a computer is offline is deleted on the others when it
  is back, unless you added it again or changed it there later.
- If your settings file is damaged, a copy of it is kept.

**Update all your computers to 0.4.** A computer that still runs 0.3 can send
a lost list as if you had deleted everything. Your 0.4 computers notice when
more than 10 things, or all of them, disappear at once. They bring them back
and tell you which computer had lost them.
They can't notice when only a few are lost, or when that computer sends default
settings. If you delete more than 10 bookmarks at once, do it on a computer
with 0.4, or they come back.

## How much space it uses

Synced data counts against your plan's cloud storage. Settings shows how much
it uses. Typical sizes, measured on real locked data:

| What | Size |
| --- | --- |
| All your settings | about 10 KB |
| A bookmark | about 0.3 KB |
| Open tabs on one computer | a few KB |
| A Wi-Fi network, an online account or an app | under 1 KB each |
| History, if you turn it on | about 2 MB for 90 days |

Most people use well under 1 MB, or a few MB with history.
