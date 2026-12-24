---
title: System Settings Control Center
description: Managing display, audio, input, network, and system options.
guide: user
category: settings
version: 0.2.0
last_updated: 2026-12-22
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
- [**Audio & Sound Devices**](audio.md) &mdash; Volume controls, input/output device selection, and application mixer.
- [**Keyboard & Input**](keyboard.md) &mdash; Key layouts, repeat rates, and custom shortcuts.
- [**Mouse & Touchpad**](mouse-and-touchpad.md) &mdash; Pointer speed, natural scrolling, and touchpad gestures.
- [**Accessibility**](accessibility.md) &mdash; Magnifier, colour filters, pointer size, live captions and voice control.
- [**Date & Time**](date-and-time.md) &mdash; Timezone selection and NTP automatic synchronization.
- [**Language & Region**](language-and-region.md) &mdash; System locale and regional formatting.
- [**Default Applications**](default-apps.md) &mdash; Preferred browser, editor, and media player associations.
- [**File Search**](file-search.md) &mdash; Finding files and folders by name instantly; which folders are included.
- [**User Accounts**](users.md) &mdash; Managing local user accounts and passwords.
- [**AppMage Account**](appmage-account.md) &mdash; Your AppMage login, plan and AI usage, the private network and sync.
- [**Online Accounts**](online-accounts.md) &mdash; Connecting cloud identities, email, storage, and AI providers.
  - [**How sync keeps your data safe**](sync-safety.md) &mdash; Your own key, what the service can see, unlocking a new computer, what syncs.
- [**Paired Devices**](connected-devices.md) &mdash; Phones and other devices that reach this computer through MageLink; what each may do, and forgetting one.
- [**Printers & Scanners**](printers.md) &mdash; Adding network and USB printers.
- [**Network & Ethernet**](network.md) &mdash; Ethernet adapters and IP configuration.
- [**Mesh**](mesh.md) &mdash; The private network between your account's computers.
- [**Wi-Fi Connections**](wifi.md) &mdash; Scanning and connecting to wireless networks.
- [**Bluetooth Manager**](bluetooth.md) &mdash; Pairing Bluetooth headphones, mice, and keyboards.
- [**Power**](power.md) &mdash; Power mode, screen-off and lock timers, automatic suspend, lid and power button, battery, remote sessions.
- [**Hardware Diagnostics**](hardware.md) &mdash; Hardware summary and sensor monitoring.
- [**System Updates**](updates.md) &mdash; Checking for, downloading and installing new AppMageOS versions, with automatic rollback.
- [**Subsystem Management**](subsystems.md) &mdash; Managing optional host extensions. Android and Windows are Boxes in Machines.
- **Help** &mdash; System › Help (also **Documentation & Help** in the Settings menu) shows these guides. They are installed with AppMageOS, so they open without the internet; links between them open on the same page and **Back** returns. **Read the online documentation** opens the website in the Browser; it is greyed while you are offline or the network needs you to sign in, and comes back by itself.

## Agent Control & Semantic Automation

Settings exposes component-owned command/state helpers through the shared application contract:

- **Panel Navigation (`settings.panel.open`)**: The AI assistant can navigate directly to any available settings panel (e.g. `appearance`, `display`, `wifi`, `audio`) and independently verify that panel contents have transitioned to the `ready` or `locked` state before proceeding.
- **Search Filtering (`settings.search.set`)**: The panel list can be dynamically filtered using search queries, updating both human UI search inputs and internal panel visibility.
- **Elevation Status (`settings.admin.toggle`)**: Request or revoke elevation through the normal native approval flow. Denial is a failure, not proof of authorization.
- **Safe Readback (`settings.state` & `settings.panels`)**: Query current panel selection, load phase, elevation status, and list all discoverable panels without side effects.

