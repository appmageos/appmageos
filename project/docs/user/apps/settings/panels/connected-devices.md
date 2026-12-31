---
title: Paired Devices
description: The phones, tablets and other computers you allowed to reach this computer through AppMage Link, what each may do, and how to forget one.
guide: user
category: settings
version: 0.3.1
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/connected-devices.md by just agent-catalogue. Edit that source, not this publication input. -->


# Paired Devices

Settings › Accounts & Access › **Paired devices** lists the AppMage Link devices (phones, tablets
and other computers) this computer trusts for you. Each one was allowed once, here on this
computer's screen, the first time it connected.

## Pair a device

The first time a device wants to use this computer, this screen shows **Pair this device?** with the
device's name and account. Switch off what it should not do, then choose **Allow** or **Don't allow**.
With **Remember for this device** on, you aren't asked again. With it off, the device is allowed until
it disconnects.

When the screen is locked the question can't be shown. The device then says that the computer is
locked, and can try again after you unlock it.

## What a device may do

Each device has its own setting for **Screen and control**, which includes your virtual machines and its camera as a webcam, and for the **Assistant**:

- **Allow**: it starts without a question.
- **Ask**: you are asked on this screen each time.
- **Off**: it is refused, and ends at once if it is on.

Screen and control also covers the device's camera and microphone. With Allow the camera starts without a
question. While it is on, the panel shows the camera sign, and the sign of the remote session ends it.

A paired phone's camera now starts without a question on this computer, also when you allowed the phone
before 0.3.1. The panel shows a sign while it is on. To be asked again, set **Screen and control** to
**Ask** for that device. Everything else such a device could do stays as it was.

A private remote desktop asks for this computer's password on its own login screen, so a new one opens
without another question.

## What each row shows

- The device's name, its platform, and whether its key is kept in hardware or software.
- Whose device it is (the AppMage login it signed in with).
- Who allowed it: you, or your policy (below).
- When it was added and last used, and **Connected now** while it has a live session.

## Rename or forget a device

- **Rename** changes only the name shown on this computer.
- **Forget this device** asks first. The device is refused here at once, its live sessions close, and it is
  signed out of your AppMage Account. To connect again it must sign in again and be paired again
  on this screen. If the portal cannot be reached, the device is still refused here, and it is
  signed out there when this computer is back online.

A device removed anywhere (from AppMage Link's Devices page, the portal or another computer) is removed
here too.

## Devices this computer can't recognise

A remote desktop from an older AppMage Link comes without a device this computer can check, so it can't
be paired. Choose what happens then:

- **Ask** (the default): you are asked each time, on this screen.
- **Allow**: it opens without a question. Anyone signed in to your AppMage Account can then open this
  desktop. Use it only for a computer nobody sits at.
- **Off**: it is refused.

An administrator can set the default for all accounts of a computer in
`/etc/appmage/paired-devices.json`, for example `{ "unrecognisedRemoteDesktops": "allow" }`. Your own
choice comes first.

## When a new device connects

- **Ask me on this screen** (the default): every new device waits until you allow it here.
- **Allow my own devices**: a device signed in with an AppMage login that is also signed in on this
  computer connects without asking. The email, the account and the AppMage user must all match, so
  if this computer has no record of the user, it asks. Signing in to the account again records it.
  Other devices are still asked about.

A browser in which you open AppMage Link on the web is paired like a phone, once, and is listed here from
then on. A browser that keeps no data, such as a private window, is a new device each time.

The Assistant can show you this list and change what a device may do. It asks you on a card each time, which says
what changes for which device. Only you can pair or forget a device.
