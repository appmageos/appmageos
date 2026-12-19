---
title: Connected Devices
description: The phones, tablets and other computers you allowed to reach this computer through MageLink, and how to remove one.
guide: user
category: settings
version: 0.2.0
last_updated: 2026-12-08
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/connected-devices.md by just agent-catalogue. Edit that source, not this publication input. -->


# Connected Devices

Settings › Accounts & Access › **Connected devices** lists the MageLink devices (phones, tablets
and other computers) this computer trusts for you. Each one was allowed once, here on this
computer's screen, the first time it connected.

## What each row shows

- The device's name, its platform, and whether its key is kept in hardware or software.
- Whose device it is (the AppMage login it signed in with).
- Who allowed it: you, or your policy (below).
- When it was added and last used, and **Connected now** while it has a live session.

## Rename or remove a device

- **Rename** changes only the name shown on this computer.
- **Remove** asks first. The device is refused here at once, its live sessions close, and it is
  signed out of your AppMage Account. To connect again it must sign in again and be allowed again
  on this screen. If the portal cannot be reached, the device is still refused here, and it is
  signed out there when this computer is back online.

A device removed anywhere (from MageLink's Devices page, the portal or another computer) is removed
here too.

## When a new device connects

- **Ask me on this screen** (the default): every new device waits until you allow it here.
- **Allow my own devices**: a device signed in with an AppMage login that is also signed in on this
  computer connects without asking. Other devices are still asked about.

A browser using MageLink on the web gets notifications only; it never connects to this computer,
so it is not listed here (see MageLink › More › Devices).

The Assistant can show you this list, but only you can remove a device or change the policy.
