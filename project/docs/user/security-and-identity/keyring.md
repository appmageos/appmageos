---
title: Secure Keyring Credential Store
description: D-Bus Secret Service API and password encryption.
guide: user
version: 0.1.0
last_updated: 2026-12-17
maturity: preview
---

# Secure Keyring Credential Store

D-Bus Secret Service API and password encryption.



## Keyring Store

AppMageOS provides a D-Bus Secret Service implementation for storing application passwords, API tokens, and SSH keys. The default keyring is encrypted with a key sealed to your account on this computer and opens by itself when you sign in. A keyring you create with its own passphrase is encrypted with that passphrase. The keyring files are in `~/.config/appmage/keyring/` in your home.

