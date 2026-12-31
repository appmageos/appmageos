---
title: System Settings Control Center
description: Managing display, audio, input, network, and system options.
guide: user
category: settings
version: 0.2.0
last_updated: 2026-12-29
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# System Settings Control Center

Managing display, audio, input, network, and system options.

![Index App Screenshot](/docs/assets/user-guide/settings/settings-main.png)

## Overview

The **Settings** application provides a centralized control panel for configuring your display resolution, sound devices, input peripherals, network connections, user accounts, and system options.

- [**Display & Resolution**](display.md) &mdash; Multi-monitor setup, resolution, refresh rates, and scaling.
- [**Appearance & Themes**](appearance.md) &mdash; Light/Dark mode and accent colors.
- [**Sound**](audio.md) &mdash; Speakers and microphone, their volumes, the volume of each kind of sound, and tests for both.
- [**Keyboard & Input**](keyboard.md) &mdash; Key layouts, repeat rates, and custom shortcuts.
- [**Mouse & Touchpad**](mouse-and-touchpad.md) &mdash; Pointer speed, natural scrolling, and touchpad gestures.
- [**Accessibility**](accessibility.md) &mdash; Magnifier, colour filters, pointer size, live captions and voice control.
- [**Date & Time**](date-and-time.md) &mdash; Timezone selection and NTP automatic synchronization.
- [**Language & Region**](language-and-region.md) &mdash; System locale and regional formatting.
- [**Default Applications**](default-apps.md) &mdash; Preferred browser, editor, and media player associations.
- [**Launcher & Search**](launcher-and-search.md) &mdash; Where a search looks, how many results it shows, and which apps the launcher lists.
- [**Startup Applications**](startup.md) &mdash; What starts at login, and which apps keep an icon in the tray.
- [**Notifications**](notifications.md) &mdash; Focus modes, urgent and quiet apps, grouping and summaries.
- [**Windows and snapping**](windows-and-snapping.md) &mdash; Snapping, reopening apps, apps that stop responding, and saved layouts.
- [**Dock & Panel**](dock-and-panel.md) &mdash; Panel layouts, applets, and the panel's height.
- [**Desktop Background**](background.md) &mdash; The desktop's wallpaper: a picture, a colour, a gradient, or one that changes.
- [**Login Screen**](login-screen.md) &mdash; The login screen's wallpaper, automatic login, and the lock screen's buttons.
- [**Workspaces**](workspaces.md) &mdash; How many workspaces there are, their names, and what belongs to each.
- [**File Search**](file-search.md) &mdash; Finding files and folders by name instantly; which folders are included.
- [**AI Models**](ai-models.md) &mdash; Models that run on this computer, with each one's licence and limits of use, and the voice on this computer.
- [**Security & Antivirus**](security.md) &mdash; Scanning files for malware, what a result means, signatures and quarantine.
- [**User Accounts**](users.md) &mdash; Your own account, other local accounts and passwords.
- [**Disks & Partitions**](disks.md) &mdash; Drives, plugged-in disks, erasing a drive and the storage pool.
- [**Storage**](storage.md) &mdash; What uses the space, and how to free some.
- [**Environment & PATH**](environment.md) &mdash; Your own variables and program folders.
- [**Device Name**](device-name.md) &mdash; This computer's name on the local network.
- [**AppMage Account**](appmage-account.md) &mdash; Your AppMage login, plan and AI usage, the private network and sync.
- [**Online Accounts**](online-accounts.md) &mdash; Connecting cloud identities, email, storage, and AI providers.
  - [**How sync keeps your data safe**](sync-safety.md) &mdash; Your own key, what the service can see, unlocking a new computer, what syncs.
- [**Paired Devices**](connected-devices.md) &mdash; Phones and other devices that reach this computer through AppMage Link; what each may do, and forgetting one.
- [**Printers & Scanners**](printers.md) &mdash; Adding network and USB printers.
- [**Network & Ethernet**](network.md) &mdash; Ethernet adapters and IP configuration.
- [**Mesh**](mesh.md) &mdash; The private network between your account's computers.
- [**Wi-Fi Connections**](wifi.md) &mdash; Scanning and connecting to wireless networks.
- [**Bluetooth Manager**](bluetooth.md) &mdash; Pairing Bluetooth headphones, mice, and keyboards.
- [**Power**](power.md) &mdash; Power mode, screen-off and lock timers, automatic suspend, lid and power button, battery, remote sessions.
- [**Hardware Diagnostics**](hardware.md) &mdash; Hardware summary and sensor monitoring.
- [**Security & Antivirus**](security.md) &mdash; Malware scans, how current the malware signatures are and when they update by themselves.
- [**System Updates**](updates.md) &mdash; Checking for, downloading and installing new AppMageOS versions, with automatic rollback.
- [**Recent Changes**](recent-changes.md) &mdash; Which settings changed, who changed them, and taking a change back.
- [**Subsystem Management**](subsystems.md) &mdash; Managing optional host extensions. Android and Windows are Boxes in Machines.
- **Help** is an app of its own. **Help** in the Settings menu opens it at this guide.

## Agent Control & Semantic Automation

Settings exposes component-owned command/state helpers through the shared application contract:

- **Panel Navigation (`settings.panel.open`)**: The AI assistant can navigate directly to any available settings panel (e.g. `appearance`, `display`, `wifi`, `audio`) and independently verify that panel contents are `ready`, `locked` or `unavailable` (with the reason why it doesn't apply to this computer) before proceeding.
- **Search Filtering (`settings.search.set`)**: The panel list can be dynamically filtered using search queries, updating both human UI search inputs and internal panel visibility.
- **Elevation Status (`settings.admin.toggle`)**: Request or revoke elevation through the normal native approval flow. Denial is a failure, not proof of authorization.
- **Safe Readback (`settings.state` & `settings.panels`)**: Query current panel selection, load phase, elevation status, and list all discoverable panels without side effects.

