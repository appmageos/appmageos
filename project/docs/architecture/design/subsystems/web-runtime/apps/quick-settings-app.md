---
title: Quick Settings App
description: Ubuntu-inspired quick settings surface for system controls.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Quick Settings App

## Purpose

Provide a compact quick settings popover similar to Ubuntu/GNOME: sound, brightness, Wi-Fi, Bluetooth, power mode, night light, dark style, airplane mode, screenshot, settings, lock, and power.

## Framework Starting Point

- Component: `QuickSettings`
- RPC: `SystemRpc`, `PowerRpc`, `NetworkRpc` later
- Service: `SettingsService`

## MVP

- Render popover matching screenshot density.
- Sound and brightness sliders with mocked or best-effort host values.
- Wi-Fi/Bluetooth/power/night/dark/airplane toggles as UI states.
- Buttons for screenshot, settings, lock, power.
- Persist dark style preference locally.

## Later

- NetworkManager/systemd-networkd integration.
- BlueZ integration.
- UPower power profiles.
- PipeWire/Pulse volume.
- Brightness device control.
- Night light compositor integration.
