---
title: "Secure Boot and AppMageOS"
description: Enroll AppMageOS's key and keep Secure Boot on (recommended for an install), or turn Secure Boot off to try the live USB.
guide: user
category: installation
version: 0.3.0
last_updated: 2026-12-19
maturity: implemented
---

# Secure Boot and AppMageOS

Secure Boot is a firmware setting that only starts software signed with a key
the computer trusts. Most computers ship trusting only Microsoft's keys, so the
AppMageOS USB drive may not start until you do one of the two things below.

- **Installing AppMageOS: enroll its key and keep Secure Boot on.** This is the
  recommended way. Your computer then starts only AppMageOS and software signed
  by Microsoft, so nobody can quietly start another system on it.
- **Only trying the live USB for a while:** turning Secure Boot off is quicker,
  and you can enroll the key later, when you install.

AppMageOS works the same either way. In 0.3 your choice does not change drive
encryption: an encrypted AppMageOS computer unlocks by itself at startup
whether Secure Boot is on or off, and turning Secure Boot on or off later never
asks for the recovery key.

## Recommended: enroll AppMageOS's key

This keeps Secure Boot on. AppMageOS's key is added **next to Microsoft's
keys**, not instead of them, so Windows on the same computer, graphics cards
and other parts that need Microsoft's keys keep working.

> [!WARNING]
> **Windows with BitLocker?** Changing the Secure Boot keys makes Windows ask
> once for its BitLocker recovery key the next time it starts. Find that key
> first (at https://account.microsoft.com/devices/recoverykey, or wherever you
> saved it) before you change anything.

> [!NOTE]
> Tested so far on a Secure Boot virtual machine and on a laptop with Insyde
> firmware. Firmware menus differ by brand (Dell, HP, Lenovo, ASUS, MSI and
> others) and may use other names for the steps below. If your computer
> differs, please tell us how it went in a GitHub issue, so we can add it here.

1. Open the firmware settings and set a **BIOS (supervisor) password**, so
   nobody can simply turn Secure Boot off later.
2. Find **Secure Boot** and clear its keys (this is often called **Reset to
   Setup Mode**, **Delete all Secure Boot keys** or **Clear Secure Boot
   keys**). Some computers also need Secure Boot set to **Disabled** before
   they let you clear the keys; that is fine, you turn it back on in step 6.
3. Save and restart from the AppMageOS USB drive.
4. As the computer starts from the USB drive, **tap the Space bar** until a
   menu appears. AppMageOS normally starts without showing it. Keep tapping:
   on some computers the menu only comes after 10 to 20 seconds.
5. Choose **Enroll Secure Boot keys: AppMageOS** and press
   **Enter**. The boot menu shows its standard warning, "Enrolling custom
   Secure Boot keys might soft-brick your machine!", and counts down for 15
   seconds. This is expected: it is shown on every computer, and because
   Microsoft's keys are enrolled too, Windows and graphics cards keep
   working. Don't press a key (a key cancels). The keys are enrolled and the computer restarts. This entry only
   appears while the keys are cleared, and only when you choose it: AppMageOS
   never enrolls keys by itself.
6. Open the firmware settings again and check that **Secure Boot** is
   **Enabled** (turn it back on if you turned it off in step 2). It should
   now show that keys are installed (often **User Mode** or **Deployed
   Mode**).
7. Start the AppMageOS USB drive again and continue as usual.

> [!NOTE]
> On some laptops with Insyde firmware, the Secure Boot settings only appear
> after you set a supervisor password (step 1), and **Erase all Secure Boot
> Settings** only appears while Secure Boot is set to **Enabled**. Clearing
> them removes every key, so until you enroll (step 5) the computer starts
> anything, even with Secure Boot shown as Enabled.

> [!NOTE]
> After enrolling, an AppMageOS installed from an older release (0.2) no longer
> starts: it was signed with a key that is not enrolled. Reinstall it from
> this release.

> [!IMPORTANT]
> Use the enroll entry, not the firmware's own "restore factory keys", after
> clearing the keys: factory keys would put back only the maker's and
> Microsoft's keys, and the AppMageOS USB drive would no longer start with
> Secure Boot on.

> [!NOTE]
> Computers that installed an earlier test build of AppMageOS may show an
> older entry, **Enroll Secure Boot keys: auto**, that adds only AppMageOS's
> key. Updating or reinstalling
> AppMageOS replaces it with the AppMageOS entry above. Until
> then, don't choose the **auto** entry: it removes Microsoft's keys.

### What gets enrolled

| Firmware list | What AppMageOS puts in it |
|---------------|---------------------------|
| Platform Key (PK) | AppMageOS's key |
| Key Exchange Keys (KEK) | AppMageOS's key, Microsoft Corporation KEK CA 2011 and KEK 2K CA 2023 |
| Allowed signatures (db) | AppMageOS's key, Microsoft Windows Production PCA 2011, Windows UEFI CA 2023, Microsoft UEFI CA 2011 and 2023, Microsoft Option ROM UEFI CA 2023 |

These are Microsoft's current Secure Boot certificates (the 2011 ones still
sign much of what is in use today, so they stay). Because Microsoft's KEK
certificates are enrolled, Windows can still install Microsoft's Secure Boot
updates, such as the list of revoked boot software.

## Quicker for trying it out: turn Secure Boot off

1. Open your computer's firmware settings (often by pressing **F2**, **Del**
   or **Esc** right after you switch it on).
2. Find **Secure Boot** (usually under **Security** or **Boot**) and set it to
   **Disabled**.
3. Save and restart from the AppMageOS USB drive.

When you install AppMageOS later, come back and enroll its key (above), then
turn Secure Boot on again.

## Why it matters

Secure Boot stops a different, unsigned system from starting on your computer
while you aren't looking. It is one more lock on the computer itself. Your
files are protected by drive encryption (see
[Install on Your Computer](manual-install.md)), which works with Secure Boot
on or off.

<!-- To do: add step-by-step screens for the common firmware brands (Insyde,
Dell, HP, Lenovo, ASUS, MSI). The menu entry's wording and the enrolled lists
were checked on a Secure Boot OVMF VM on 2026-12-17; confirm on
each brand that Microsoft's keys stay enrolled and Windows still starts. -->
