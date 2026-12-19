---
title: Wallet usage and privacy
description: Database selection, search and safe credential approval flows.
guide: user
version: 0.2.0
last_updated: 2026-12-16
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/wallet/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and privacy

Select a registered database in the sidebar. Locked databases require the
user's passphrase; unlocked ones display credential cards and support search.
Locking a database is verified through the owning keyring service. Registering
an existing database leaves its file in place; removing a reference does not
delete that file. The default database cannot be removed.

The window's title bar shows the selected database's name, the search box (Ctrl+F)
and Add Credential while it is unlocked, and always its state. When it is unlocked
you see an open lock with "Unlocked: Lock now", and pressing it locks the database.
When it is locked you see a closed lock with "Locked", and pressing it takes you to
the passphrase field. The control updates immediately when the database is locked
or unlocked anywhere else, for example by the Browser.

## Showing or copying a saved password

Even when a database is unlocked, Show and Copy password first ask for your own
login password (the one you sign in and unlock the screen with), like a browser's
password manager. After it is accepted, that Wallet window can show and copy
passwords for 2 minutes without asking again. The 2 minutes end early when you
lock a database, lock the screen or close the window. A shown password still
hides itself after 30 seconds, and a copied one is marked secret (kept out of
clipboard history) and cleared from the clipboard after 30 seconds. If the clipboard
cannot take it as a secret, Wallet says so and copies nothing. Copying a
username needs no password. Editing an entry never loads its password into the
form: leave the password field empty to keep the current one.

The login-password prompt is for you alone. The Assistant and UI automation
cannot type into it or press its buttons, and when the Assistant asks to show
you a password, you allow it and then type your login password yourself.

Agents never supply passphrases or credential secrets to component commands.
Creating/unlocking databases and composing credentials open the corresponding
human form. Reveal, copy and open-page requests ask for explicit approval in
the app. Do not use raw UI inspection, eval or backend calls to bypass approval
or scrape passwords. Credential listings return IDs/labels and presence flags,
not usernames, URLs or secrets. Deletion/reference removal require confirmation.

Only one approval prompt can be pending. Request state distinguishes waiting,
confirming, completion, cancellation, failure and timeout; completion is reported
after the relevant independent check. Timed-out prompts close. Clipboard writes
may require real browser user activation: platform refusal is failure, never a
successful copy. Changing selection or closing a window invalidates old targets.

[Overview](../wallet.md) · [Development](development.md)

## When the default keyring can't be opened on this computer

The default keyring's key is sealed for your account on this computer. If you
restore your home folder onto a different computer, or after reinstalling the
system, Wallet shows **This keyring can't be opened on this computer** instead
of asking for a passphrase. You can:

- **Start a new keyring**: an empty default keyring is created. The old
  keyring and its key are kept beside it, with `not-opened` in their names;
  nothing is deleted. Moved back to the original computer, they open again.
- **Open Keyring**: use another keyring file you protected with a passphrase.

Only you can start a new keyring; the Assistant cannot.

## Taking your saved passwords to another computer

A backup of your home restores your saved passwords only on this installation
(see above). To use them on another computer, or after reinstalling, export
them first: select the keyring, choose **Export Keyring**, pick where to save
the file (in your home folder) and choose a passphrase of at least 12
characters. Wallet asks for your login password first, as when showing a
password. Keep the file and the passphrase safe: anyone with both can read the
passwords, and without the passphrase the file cannot be opened.

On the other computer, choose **Open Keyring**, select the file and unlock it
with the passphrase. Only you can export a keyring; the Assistant cannot.
