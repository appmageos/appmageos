---
title: Boot & Startup Issues
description: Resolving boot failures and initramfs errors.
guide: user
version: 0.3.0
last_updated: 2026-12-19
maturity: preview
---

# Boot & Startup Issues

Resolving boot failures and initramfs errors.



## The USB drive or the installed system does not start

If the computer skips the AppMageOS drive, or shows a message about a
security violation or an unsigned image, Secure Boot is probably blocking it.
Turn Secure Boot off, or enroll AppMageOS's key. See
[Secure Boot and AppMageOS](../getting-started/secure-boot.md).

## Boot Diagnostics

If the system fails to reach the login shell, review kernel boot parameters by removing `quiet` from systemd-boot loader options.

