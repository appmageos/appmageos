---
title: Appearance and Third-Party Application Integration
status: active
date: 2026-06-21
description: Technical preview documentation for Appearance and Third-Party Application Integration.
guide: architecture
version: 0.1.0
last_updated: 2026-06-21
maturity: concept
---

# Appearance and Third-Party Application Integration

## Contract

`OSConfigurationService` owns the per-user `appearance` record. `ApplicationClient.appearance` is the runtime authority in every framework page: it validates and caches the record, applies semantic CSS properties before layout creation, updates the framework type scale, sets `color-scheme`, and emits `themeChanged` plus `appearanceChanged`. `OSThemeSelector` is the narrow RPC/socket bridge; it is not a second theme engine.

The versioned record contains light/dark mode, accent, contrast, reduced motion,
UI/content/terminal font families and sizes, icon theme, and cursor theme. Wallpaper
selection is intentionally separate: `WallpaperService` owns the per-target
`wallpaper-state` record, its resolved local cache, layout, provider filters, and
rotation schedule for desktop versus login/lock. The legacy `appearance.wallpaper`
field is migration-only and must not become a second wallpaper authority. AppMage
themes are declarative token bundles. Arbitrary theme CSS or JavaScript is prohibited.

AppMage does not use a standalone `appmage-wallpaper.service` or timer; rotation and cache
refresh are session-runtime responsibilities. A user-tmpfiles migration removes
those obsolete units from persistent homes before the user manager reaches
`basic.target`, preventing them from resurfacing after an OS rebuild or upgrade.

Themes may also select a declarative shell preset. A preset owns panel count,
edge, thickness, visual style, applet regions, and dock presentation. The dock is
always a panel applet; there is no standalone dock layer-shell surface. Platform
layouts such as Cupertino and Ubuntu use multiple panels when they need an
independent dock strip. Theme selection supplies defaults, while an explicit
custom panel layout remains the user override.

## Semantic Typography

- `--app-font-ui` and `--app-font-ui-size`: labels, navigation, buttons, menus and status text.
- `--app-font-content` and `--app-font-content-size`: fields, editors and user content.
- `--app-font-terminal` and `--app-font-terminal-size`: fixed-cell terminal renderers.

Framework `--ab-text-*` tokens are derived from the UI size. DOM components inherit changes automatically. Canvas renderers subscribe to `appearanceChanged` and explicitly remeasure. Component CSS must not introduce product font stacks or fixed base text sizes.

System fonts are Noto, Noto CJK, Noto Color Emoji, JetBrains Mono, Liberation, DejaVu and Nerd Font Symbols. Liberation supplies document/web metric compatibility. Extra Noto variants remain optional because of their image cost. User fonts belong in `$XDG_DATA_HOME/fonts`; future font-management UI must use the file broker, refresh fontconfig, and never grant broad filesystem access.

## Native And Flatpak Propagation

The immutable image installs `flatpak`, `xdg-desktop-portal`, the GTK and wlroots portal backends, GSettings schemas, and Adwaita icons. `/usr/share/xdg-desktop-portal/appmageos-portals.conf` routes ScreenCast/Screenshot to wlroots, Settings and general dialogs to GTK.

`NativePreferences` maps the AppMage appearance record to `org.gnome.desktop.interface` color scheme, GTK theme, fonts, icon/cursor theme and animation preference. GTK 3/4 skeleton settings provide a first-launch fallback. Runtime changes flow through GSettings and the Settings portal; launcher environment variables are compatibility fallbacks, not the primary theme mechanism.

Flatpak receives host fonts and icons through its standard host mounts. Exact custom GTK/Qt themes require runtime theme extensions for every compatible branch and are not assumed. AppMage applications receive the complete palette; compliant third-party applications receive standardized light/dark, accent/contrast where supported, reduced motion, fonts and icons. Applications that hard-code colors cannot be forced safely and may require a documented per-app compatibility profile.

## Rebuild And Live-Sync Ownership

Image packages live in `mkosi.conf`. System portal/font configuration and per-user defaults live under `mkosi.extra`. `just sync` deploys rebuild-owned `/etc`, portal and `/etc/skel` files without overwriting an existing user's appearance record. A successful VM-only edit is incomplete until represented in these host sources.

## Verification

Release validation must cover AppMage WebKit surfaces, GTK 3, GTK 4/libadwaita, Qt 6, Electron/Chromium and at least one Flatpak from GNOME and KDE runtimes. Verify initial paint, live light/dark changes, font discovery, portal `ReadAll`/`SettingChanged`, RTL, high contrast, reduced motion and restart persistence.
