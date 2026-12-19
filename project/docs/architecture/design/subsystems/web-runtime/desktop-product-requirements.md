---
title: Desktop Product Requirements
description: Product and UX requirements for the AppMageOS login shell, lock screen, desktop, panel, launcher, and built-in apps.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-12-16
maturity: concept
---

# Desktop Product Requirements

## Objective

Build a functional, polished, framework-backed desktop environment for AppMageOS. The desktop should feel familiar to Windows and Ubuntu users while taking advantage of the web-native shell for fast iteration, consistent styling, and deep OS integration.

The attached Ubuntu screenshots define the initial visual direction:

- Minimal dark top panel.
- Left app launcher/dock behavior inspired by Ubuntu.
- Quick settings panel with large toggles and sliders.
- Calendar/notification panel with grouped notifications, date view, and Do Not Disturb.
- App grid search and application categories.

## Typography And Sizing

The desktop must use crisp Linux-available fonts and predictable sizing:

- Prefer system UI fonts available in the image, with Noto/DejaVu fallbacks.
- Use consistent base font sizing similar to Windows/Ubuntu desktop UIs.
- Avoid oversized marketing-style typography inside shell surfaces.
- Use dense but readable panel, menu, launcher, and app chrome text.
- Ensure text never overlaps or overflows controls on 1280x720 and common laptop displays.
- Preserve clear focus states for keyboard navigation.

## Login Shell

Login shell requirements:

- Windows-like full-screen login experience.
- Rotating background image support.
- Our own bundled wallpaper by default, working offline; online rotation (e.g. Wallhaven) is opt-in, safe-for-work only, at most once a day.
- User selection and password/PAM authentication.
- Power actions: shutdown, restart, suspend where available.
- Accessibility and input options.
- Network status entry point.
- Clock/date display.
- Error and locked-out states.
- No SaaS signup, OAuth, or cloud auth in the base OS login.

## Lock Screen

Lock screen requirements:

- Reuse login visual language.
- Fast local unlock.
- Clock/date.
- Notifications preview policy.
- Media controls if available.
- Power/session actions where safe.
- Must block input to underlying windows through native shell/compositor support.

## Desktop Root

Desktop requirements:

- Configurable wallpaper.
- Desktop context menu.
- Drag and drop on desktop.
- Optional desktop icons/folders.
- Workspace overview.
- Search entry point.
- App launch and file launch integration.
- Clipboard integration.
- Keyring/authentication prompts.
- Screenshot and screen recording entry points.

## Panel

Panel requirements:

- Real panel, not decorative.
- App indicators and app menu entry points.
- Clock/calendar entry.
- Network, sound, battery, power, Bluetooth, and status indicators.
- Notification indicator.
- Panel context menu.
- Keyboard-accessible controls.
- Configurable position and behavior in later phases.

## Dock And Task Switching

Dock requirements:

- Default left-side Ubuntu-like launcher.
- Pinned apps.
- Running app indicators.
- A dot below launched apps.
- Multiple dots for multiple instances.
- A distinct active indicator for active window.
- Pin/unpin from running apps.
- Right-click app actions.
- Drag reorder pinned apps.
- Launch new instance where supported.
- Show all launched apps in panel/task switching model.

Task switching requirements:

- Alt+Tab behavior familiar to Windows/Ubuntu users.
- Window preview support where available.
- Keyboard navigation.
- Minimize, restore, close, maximize, and focus actions.

## Window Management

Target behavior:

- Standard close/minimize/maximize.
- Move and resize.
- Snap left/right/top.
- Alt-drag move.
- Always-on-top.
- Window menu.
- Keyboard shortcuts compatible with common Windows/Ubuntu habits where possible.
- Workspace movement and workspace switching.
- Native app windows and web app windows represented in a single model.

Virtual desktops/workspaces can be phased if compositor integration is too deep for Phase 1, but the model should reserve the concept from the start.

## App Launcher And Registration

Application discovery must use standard Linux registration first:

- XDG `.desktop` entries.
- Standard app directories under `/usr/share/applications`, `/usr/local/share/applications`, and `~/.local/share/applications`.
- Flatpak exported desktop entries.
- Snap exported desktop entries where present.
- MIME associations through `mimeapps.list`.
- AppStream metadata where available.

AppMage-specific app metadata is an overlay, not a replacement. Windows apps, Android apps, AppMage web apps, and future packaged apps should generate desktop entries and optional AppMage metadata.

Launcher requirements:

- Search.
- Categories.
- Recent apps.
- Pinned apps.
- Installed apps.
- Native, Flatpak, Snap, Windows, Android, web, and built-in OS app entries.
- App actions where defined by `.desktop` files.
- Default app chooser for file types in a later phase.

## Built-In OS Apps

Built-in apps should be framework components or framework-hosted app windows. Larger apps can use iframe or separate WebKit isolation.

Roadmap apps:

- File manager.
- Terminal.
- Process manager.
- Process monitoring widgets.
- Notification center.
- Calendar.
- Settings.
- Screenshot grabber.
- Unified app center.
- Text editor.
- Image editor.
- Video player.
- PDF viewer.
- Clipboard manager.
- Keyring UI.
- Default app chooser.

Each app needs its own task and design document before full implementation.

## Phase 1 Functional Definition

The first functional desktop slice should deliver:

- Framework-backed app booting in the current web-runtime.
- Desktop plugin loaded.
- OS profile with SaaS/AI/DB disabled.
- Login screen component.
- Lock screen component.
- Desktop root component.
- Panel and dock.
- App launcher reading at least static built-in app metadata, then XDG entries.
- Quick settings shell.
- Calendar/notification shell.
- Basic native app launch path.
- Persistent documentation and task breakdown for all larger apps.

## Known Deferred Items

- Plymouth boot logo still shows Arch on boot and oversized AppMage logo on shutdown. Tracked separately.
- QEMU SDL keyboard grab remains a host display frontend issue. Do not switch to GTK because it causes resolution regressions; do not use `show-cursor=on` because it causes a double cursor.
- Full workspace/compositor integration may be phased after the panel/dock/window model is stable.
