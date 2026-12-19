---
title: Desktop Themes & Styling
description: Customizing colors, dark mode, and visual styles in AppMageOS.
guide: user
category: personalization
version: 0.3.0
last_updated: 2026-12-19
maturity: preview
---

# Desktop Themes & Styling

Customizing colors, dark mode, and visual styles in AppMageOS.


## Overview

AppMageOS provides visual customization controls allowing you to personalize color schemes, switch between Light and Dark modes, and select curated accent palettes across the entire desktop environment.

## Accessing Theme Settings

To customize your desktop theme:
1. Open the **App Launcher** (Super key or click top-left launcher icon).
2. Select **Settings** &rarr; **Appearance**.
3. Locate the **Theme & Style** section.

## Desktop styles

A desktop style changes more than colours: the panel and dock, the window buttons and title, the
launcher, menus, how things move, and its own wallpapers. Five styles come with the system; four
more are in the App Store. Choose one in **Settings → Appearance**, or ask the Assistant ("make it
look like a Mac").

| Style | What it is like |
|---|---|
| **Orion** | The AppMage look (the default): one top panel with the dock in the middle. |
| **Silk** | Mac-like: top bar, magnifying dock, coloured window buttons on the left. See [Mac-like style](mac-style-theme.md). |
| **Slate** | Windows-like: centred taskbar with Start, Start-style menu. See [Windows-like style](windows-style-theme.md). |
| **Yaru** | Ubuntu-like: top bar and full-height left dock. See [Ubuntu-like style](ubuntu-style-theme.md). |
| **Synthwave** | Neon on dark, with fiery window openings. |

In the App Store: **Crystal** (a glassy, older Windows-like desktop with a left-aligned taskbar),
**Lumen**, **Nordic Frost** (Orion's layout in cool, calm colours) and **Platinum** (a retro, solid
grey desktop without translucency or window animations). If you already use one of them, it stays
on your computer and keeps working.

**Each style brings its wallpapers.** Switching style also switches to that style's wallpaper,
unless you chose your own picture, colour or gradient; then your choice stays. In
**Settings → Desktop Background → Image**, the current style's pictures come first; turn on
**Use the style's wallpaper** to follow the style again.

**Reduce Motion** (Settings → Appearance) turns off the dock's magnification and bounce and
the window animations in every style.

## Theme Controls & Options

### Light / Dark Mode
- **Light Mode**: High-contrast, crisp daylight theme for office environments.
- **Dark Mode (Default)**: Modern deep-navy dark aesthetic designed for reduced eye strain.
- **System Sync**: Automatically matches host display preferences where applicable.

### Accent Color Palettes
Select from 6 curated HSL accent palettes that instantly update desktop panels, active window highlights, launcher buttons, and widget borders:
- **AppMage Indigo** (Default)
- **Cyan Nebula**
- **Emerald Forest**
- **Sunset Amber**
- **Rose Velvet**
- **Slate Titanium**

### Glassmorphism & Visual Effects
- **Translucency / Blur**: Toggle backdrop blur effects on top panel, quick settings overlay, and dock background.
- **Corner Radius**: Choose between Standard (8px), Rounded (12px), or Sharp window edges.

## Changing Themes Programmatically

You can also change theme settings via the `os-cfg` CLI tool:

```bash
# Set dark mode
os-cfg rpc call OSConfigurationRpc.updateSettings '{"name":"appearance","settings":{"mode":"dark"}}' --uid 1000

# Set accent color
os-cfg rpc call OSConfigurationRpc.updateSettings '{"name":"appearance","settings":{"accent":"emerald"}}' --uid 1000
```

## Limitations

- Importing GTK3/GTK4 CSS theme files is planned for a later release.
- Changing the system icon pack is planned for a later release.
- To make a theme of your own, ask the Assistant. See [Make your own apps, widgets and themes](../../app-center/make-your-own.md).
