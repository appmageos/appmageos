---
title: Wallet usage and privacy
description: Database selection, search and safe credential approval flows.
guide: user
version: 0.4.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/wallet/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and privacy

Select a registered database in the sidebar. A keyring you created asks for its
passphrase when it is locked. The default keyring has none: it opens with a key
kept on this computer, so when it is locked you only press **Unlock**, in Wallet
and when an application asks for it. Unlocked keyrings show credential cards and
support search. In a narrow window the list of keyrings is a drawer, opened with
the button in the title bar; choosing a keyring closes it.
Locking a database is verified through the owning keyring service. Registering
an existing database leaves its file in place; removing a reference does not
delete that file. The default database cannot be removed.

The window's title bar shows the selected database's name, the search box (Ctrl+F)
and Add Credential while it is unlocked, and always its state. When it is unlocked
you see an open lock with "Unlocked: Lock now", and pressing it locks the database.
When it is locked you see a closed lock with "Locked", and pressing it takes you to
the passphrase field, or to Unlock. A locked keyring that you choose waits in its passphrase
field, so you can type at once. The control updates immediately when the database is locked
or unlocked anywhere else, for example by the Browser.

If your keyrings or a keyring's entries cannot be read, Wallet says so and offers
**Try again**; it never shows that as an empty keyring. A change that could not be
saved is told as such, and nothing is changed.

Everything works with the keyboard: Tab reaches every keyring, card button and web
address, Escape closes a dialog, and Enter in a field presses its main button.

## Adding a login, and the Browser

**Add Credential** saves a title, a username, a password and a web address. With the
address of a page where you sign in, in the default keyring, the Browser offers the
login on that site, exactly as if it had saved it. `shop.example` means
`https://shop.example`; the Browser fills only https pages (and pages of this
computer), and only on the same site address, so `accounts.shop.example` is another
site. Changing the address moves the login to the new site, and emptying it takes the
login out of the Browser. One username can be saved once per site. When an edit keeps the
password but changes its site, the dialog says so before you save. Only you can save,
create, open, import or export here: the Assistant can open these dialogs and fill in
what isn't secret, never press their buttons.

**Make a password** fills in a new password from the system's random source, 20
characters long unless you choose another length, with or without symbols. It stays
covered. Save the entry, then copy it from its card into the website.

## Importing from another password manager or browser

1. In the other program, export your passwords as a CSV file. Chrome, Edge, Firefox,
   Safari, Bitwarden, 1Password, LastPass, KeePassXC, Proton Pass and Dashlane can.
2. In Wallet, select the keyring (the default one, for the Browser), choose
   **Import passwords** and choose the file.
3. Wallet says how many logins are new, already saved, or saved here with another
   password. For the last ones you decide: keep what is here, or take the file's.
4. Choose **Import**. Everything is saved, or nothing is.
5. Delete the file, also from the Trash. It is not encrypted: anyone who opens it can
   read your passwords.

The file is read once. Its passwords wait in memory until you decide, for at most five
minutes, and are forgotten when a keyring or the screen is locked or the window closes.
Notes and two-factor codes are not imported; Wallet tells you how many entries have
them, so you can copy them elsewhere first. If a file has two passwords for one
username at one site, the second is saved too, marked "(2)", and is not offered in the
Browser. The Assistant can open this dialog for you, but only you choose the file and
import; it learns only the numbers.

## Showing or copying a saved password

Even when a database is unlocked, Show and Copy password first ask for your own
login password (the one you sign in and unlock the screen with), like a browser's
password manager. After it is accepted, that Wallet window can show and copy
passwords for 2 minutes without asking again. The 2 minutes end early when you
lock a database, lock the screen or close the window. A shown password still
hides itself after 30 seconds, and a copied one is marked secret (kept out of
clipboard history) and cleared from the clipboard after 30 seconds. If the clipboard
cannot take it as a secret, or the password cannot be read, Wallet says so and copies nothing. Copying a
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
not usernames, URLs or secrets. A login that the Browser saved has its site as its address.
A keyring marked `unavailableHere` can't be unlocked on this computer: tell the person so,
instead of asking them to unlock it. Deletion/reference removal require confirmation.

Only one approval prompt can be pending. Request state distinguishes waiting,
confirming, completion, cancellation, failure and timeout; completion is reported
after the relevant independent check. Timed-out prompts close. An import has no such limit
once the person has chosen the file. Clipboard writes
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
