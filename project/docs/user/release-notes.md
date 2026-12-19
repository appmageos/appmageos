---
title: Release Notes
description: What changed in each published AppMageOS release, newest first.
guide: user
version: 0.3.0
last_updated: 2026-12-18
maturity: implemented
---

# Release Notes

This page lists every published AppMageOS release, newest first. See
[Downloads](/downloads) for the current release image.

## v0.3.0 — 2026-12-19 {#v0-3-0}

[Download AppMageOS-0.3.0-x86_64.img.xz](/artifacts/public/AppMageOS-0.3.0-x86_64.img.xz)
([SHA-256](/artifacts/public/AppMageOS-0.3.0-x86_64.img.xz.sha256),
[signature](/artifacts/public/AppMageOS-0.3.0-x86_64.img.xz.sig),
[download signing key](/artifacts/public/AppMageOS-download-signing-key.pem)) —
this is also the current release; [Downloads](/downloads) always points here
too. How to check the signature is in
[Download and Verify](./getting-started/download-and-verify.md). The download
signing key's SHA-256 fingerprint is
`886df6bb2dd1c7d9cb220929ccff72ff3e0524d2542fe51cbc20ed638088ba90`.

AppMageOS 0.3 replaces 0.2. Your computers now work together through one
AppMage Account, and the Assistant can take on longer work.

**Coming from 0.2: please reinstall**

- A 0.2 computer cannot update to 0.3. We moved release signing to new keys
  kept in a hardware key, and 0.2 only trusts the old ones. We're sorry: we
  promised 0.2 would keep updating, and it can't. Back up your files, then
  install 0.3 from a new download. Your AppMage Account stays as it is: sign
  in during setup and the computer joins it again.
- From 0.3 on, updates are signed with the new keys, so this won't happen
  again.

**AppMage Account and your computers**

- The account is now called **AppMage Account** on your computer and
  **MageLink** on the web. Add it in Settings → AppMage Account; the computer
  joins on its own.
- **Sync between computers.** Choose what follows you: bookmarks and tabs,
  settings, apps, Wi-Fi and online accounts. History and copied text are off
  until you turn them on. Unlock a new computer by approving it on another
  device or with your recovery code.
- If your account reports a computer lost, it locks every session on it.
- **Use your phone with your computer** through MageLink: as a touchpad,
  keyboard or webcam (it asks first), to chat with the Assistant and to get
  its notifications. Manage devices in Settings → Connected devices.
- **AppMage mesh** connects your computers directly where it can, and through
  a relay where it can't. Its status is in Settings and Quick Settings.

**The Assistant**

- Choose how much it may do on its own: **Assisted** asks before changes,
  **Auto** has a reviewer check each step, **Locked** keeps it read-only. It
  asks once, up front, for what a task needs.
- It remembers past conversations, searches the web, and shows its sources.
- It can hand parts of a task to helpers, keep working after you close its
  window, and wake up on a schedule or when something happens.
- **Voice**: say "Hey AppMage", or "Hey Spark" for the avatar, or press
  Super+Shift+A. Talk over a reply to change course.
- It can place phone calls for you, after you approve the call plan.
- **AppMage Cloud** is the default AI service, through your account. Settings
  shows how much you use.

**Make your own**

- Ask the Assistant to make an app, widget or theme. It builds and installs
  it, and you can publish it from App Center → **My creations**.
- Install a website as an app, with its own icon and window.
- **Studio**, a new app for making videos on your computer: timeline,
  captions, narration and sound.
- **Projects** keeps tasks, documents and milestones together, and the
  Assistant can manage them for you.

**Apps in Boxes**

- Install Android, Windows and Linux (Ubuntu or Arch) apps from App Center.
  They run in **Boxes**, which you manage in Machines. App Center shows the
  download size and permissions before the first install.
- A Box reaches only the folders you share with it, and keeps its own
  secrets.

**Desktop**

- Arrange windows in slots and tiles, snap them to a grid, and save
  layouts. Windows remember where they were.
- Live previews when you hover over the dock, Quick Look from search and the
  file picker, a keyboard shortcut sheet and clipboard history.
- New themes, and themes and extensions you make yourself.
- Focus modes for notifications, reply from a notification, and a short
  summary of a busy stack.
- A new screen starts at a comfortable size worked out from how big it really is, instead of a tiny 100 %. Change it any time in Settings → Display.
- Every built-in app has the same title bar, with its main actions in it.
- Screenshots and screen recordings of a screen, a window or a webcam.
- Text Editor and Office show changes from the Assistant at once.
- Menus and panels open faster: under 150 ms, and Files and Settings in
  about a second.

**Accessibility**

- A magnifier that follows your typing, colour filters, larger pointers,
  live captions, and a screen reader switch. Built-in apps name their
  controls for screen readers.

**Security**

- On computers with a security chip, the installer can encrypt the whole
  computer. It is off by default in 0.3: turn it on in the installer's Review
  step. It unlocks by itself at startup, and the installer shows you one
  recovery key before it starts, which opens the drive if that ever fails.
  Administrators can see it again in Settings › Security. All home folders
  share the drive's space.
- Web pages run in a sandbox again, and an old way of running unchecked code
  in the panel is gone.
- Commands that run code always ask, and some approvals can only be given by
  a person.
- Settings → Security no longer claims protection it doesn't give.

**Known limitations**

- **Secure Boot**: most PCs trust only Microsoft's keys, so either turn Secure Boot off or enroll
  AppMageOS's key from the USB drive's boot menu and keep it on. See
  [Secure Boot and AppMageOS](getting-started/secure-boot.md).
- **64-bit Intel and AMD PCs only.** ARM devices come later.
- **Windows apps** run through Wine. A full Windows virtual machine for apps
  that need more is planned.
- Only one person at a time can run **Android** on a computer.
- Some firewall options for the private network (sharing your local network,
  internet gateway) are gone for now and return in a later
  release.
- The Assistant's control of individual apps has not yet been formally
  qualified on an installed system: the release check reports 2 of 27
  built-in apps qualified for 0.3.0. Check important changes the Assistant
  makes.
- **Encryption is off by default.** On some computers the security chip
  doesn't always unlock the drive at startup, and then only the recovery key
  opens it. If you turn encryption on, keep that key somewhere safe. Saving
  it to your AppMage Account comes in a later release.

## v0.2.0 — 2026-12-01 {#v0-2-0}

[Download AppMageOS-0.2.0-x86_64.img.xz](/artifacts/public/AppMageOS-0.2.0-x86_64.img.xz)
([SHA-256](/artifacts/public/AppMageOS-0.2.0-x86_64.img.xz.sha256),
[signature](/artifacts/public/AppMageOS-0.2.0-x86_64.img.xz.asc),
[release signing key](/artifacts/public/AppMageOS-release-signing-key.asc)).
How to check the signature is in
[Download and Verify](./getting-started/download-and-verify.md).

AppMageOS 0.2 is the release you can install, live in and keep up to date. It
replaces the 0.1 Technical Preview.

**The Assistant**

- An assistant built into the system. Ask in plain words and it works across
  the desktop and the built-in apps: finding files, changing settings,
  drafting messages, or carrying on with a longer task. It shows every step it
  takes, remembers your conversations, and can schedule itself to come back to
  a task later.
- **Spark**, the Assistant's animated companion on the desktop, for live
  conversations by voice or text.
- Use the AI provider you prefer, or run a model on your own computer.
- Talk to it with no account or internet service: speech recognition and the
  voice run on your computer. A wake word is available when you turn it on in
  Settings.

**New and rebuilt apps**

- **Mail** — every account in one inbox, with conversations kept together and
  fast search.
- **Contacts** — people from all your accounts in one address book, with
  duplicates easy to merge.
- **Chat & Phone** — conversations in one place, including WhatsApp, and calls
  from the desktop over your own phone service.
- **Media** — music, video and internet radio.
- **Office**, rebuilt from the ground up for documents, spreadsheets and
  presentations.
- **Browser** — part of the system, with the same look, shortcuts and dialogs
  as everything else.
- **Machines** (preview) — virtual machines and containers on your own
  computer, from one app: create them by hand or deploy a ready-made setup,
  then open each one's screen, terminal, logs and usage.
- **Experience Center** — live, interactive 3D scenes on your desktop: the
  solar system, the human body from real anatomical models, space flight and
  racing. Models are credited on screen and anything illustrative is labelled.

**Installing and updating**

- **Installing is no longer experimental.** Erase a drive and install, install
  alongside Windows or Linux and choose at startup, or reinstall over an
  existing AppMageOS — keeping your files or starting fresh. See
  [Install on Your Computer](./getting-started/manual-install.md).
- **Portable USB** — turn the drive you started from into your own AppMageOS
  that you can carry, and that receives updates.
- **System updates** download only what changed, are signed and verified, keep
  going through a dropped connection, and roll back on their own if a new
  version fails to start. See [System Updates](./settings/system-updates.md).
- Release images are now signed; the signing key's fingerprint is
  `6299 0B43 58F3 CADE EDBD  1369 F137 CA40 0AAE 9516`.

**Everywhere else**

- Every app and setting in **English, Spanish, Arabic, Tamil and Hindi**.
- **Search** from the desktop for apps, files, settings and people, with quick
  answers for sums, unit conversions and time zones.
- **Cloud drives** appear as ordinary folders, stay in sync, and can be shared
  with the other people on your computer.
- **Bluetooth** devices show up, pair, and reconnect on their own.
- Display changes now apply right away, with a countdown that puts the old
  settings back if the new ones don't work.
- Built on a fresh base: Linux 7.3, systemd 262 and WebKitGTK 2.54.

**Security**

- Accounts created on 0.1 shared one publicly known key for their default
  keyring. 0.2 replaces it with a fresh key the first time it starts, without
  losing anything stored in it.
- Administrator approval is now tied to the app that asked for it and is
  withdrawn when you lock the screen; another app can no longer reuse it.
- Installing and managing the Android and Windows subsystems goes through a
  dedicated, verified system service instead of general-purpose
  administrator access.
- **Remote login (SSH) is off by default.** Turn it on or off in Settings →
  Firewall when you need to sign in from another device; it asks for an
  administrator.

**Known limitations**

- **Secure Boot** must be turned off on most PCs before starting AppMageOS. A
  guided way to keep it on is planned.
- **Set up with a code** (installing a machine an organization has prepared)
  is a preview: it shows the setup but doesn't install yet.
- **Windows apps** run through Wine; an isolated Windows environment for the
  ones that need more is still in development.
- **64-bit Intel and AMD PCs only.** ARM devices come later.
- The Assistant's control of individual apps has not yet been formally
  qualified on an installed system: the release check reports 0 of 26
  built-in apps qualified for 0.2.0. App-by-app qualification is planned
  for 0.3; until then, check important changes the Assistant makes.

## v0.1.0 — 2026-08-14 {#v0-1-0}

[Download AppMageOS-0.1.0-x86_64.img.xz](/artifacts/public/AppMageOS-0.1.0-x86_64.img.xz)
([SHA-256](/artifacts/public/AppMageOS-0.1.0-x86_64.img.xz.sha256)).

The first published release of AppMageOS: a Technical Preview built on
Arch Linux, with a native Rust/GTK4/WebKitGTK desktop shell and a
web-native application platform.

**What's included:**

- **Live-boot installer** with a first-boot choice of trying AppMageOS
  without changing your computer, persisting to the USB drive you booted
  from, or installing to disk.
- **App Center** — one catalog and install/update/uninstall/launch flow
  across Flatpak, OCI/Podman containers, CLI tools, Windows apps (via
  Wine), and Android apps (via Waydroid), with live progress and
  disk-space checks before an install starts.
- **A full desktop environment** — panel, dock, launcher, right-click
  desktop menu, resizable widgets, and a theming system with several
  built-in presets.
- **Android and Windows subsystems** you can install, enable, disable, and
  uninstall like any other app.
- **Settings** covering display, keyboard, sound, network, timezone/locale,
  theming, user accounts, and portal connectivity.
- **Files, Terminal, and an Office/CryptPad integration** as first-party
  apps, plus native multi-user remote desktop sessions.
- **OSPortal integration** for device provisioning and remote management.

**Known limitations in this preview:**

- Flatpak install and disk-space checks use a general size estimate
  rather than each app's exact download size — an install can still fail
  partway through on a nearly-full disk even after passing the initial
  check.
- Flatpak runtimes install per-user rather than shared system-wide, so
  disk usage is higher than it needs to be with multiple user accounts.

As a Technical Preview, expect rough edges. See [Downloads](/downloads)
for the image and installation instructions.
