---
title: Smart Cards & Signing Keys
description: Using a smart card reader or a USB signing key with SSH, Git and GnuPG.
guide: user
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
---

# Smart Cards & Signing Keys

Connect a USB card reader, or a USB key that holds a smart card. No driver or setup is needed.

## See whether it is found

Open Terminal and type `opensc-tool -l`. It lists the readers and says whether a card is in them.

## Use it

- **SSH:** `ssh -I /usr/lib/opensc-pkcs11.so person@computer` signs in with the key on the card.
- **GnuPG:** `gpg --card-status` shows an OpenPGP card. Signing asks for its PIN.
- **Other programs** that ask for a "PKCS#11 module" take `/usr/lib/opensc-pkcs11.so`.

## Who can use it

Only the person signed in at the screen. Somebody connected over SSH or remote desktop, and other accounts, can't.
Boxes and apps from App Center don't see the card.

## It isn't found

- Take it out and connect it again, then try `opensc-tool -l` once more.
- If GnuPG used the card just before, type `gpgconf --kill scdaemon`: it can keep the card for itself for a while.
- A few old readers need `systemctl start pcscd.socket` in Terminal, with an administrator's password.
