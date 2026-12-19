---
schemaVersion: 1
id: architecture/design/ui/theme-capabilities
title: Theme Capabilities
description: What a desktop theme can change beyond colours (title bar, dock and taskbar, launcher, skins, blur, motion and the compositor's window animations), all as data in the theme's JSON, never as code that names a theme.
guide: architecture
version: 0.1.0
created: 2026-12-05T18:36:45.912Z
updated: 2026-12-06T09:00:00.000Z
tags: [themes, appearance, desktop, wayfire]
links: [architecture/design/ui/ui-token-consistency, architecture/design/ui/window-placement-tiling-and-layouts]
last_updated: 2026-12-06
maturity: planned
---
# Theme Capabilities

A theme can make the desktop feel like another system (Mac-like, Windows-like, Ubuntu-like), not
only recolour it. It does that by choosing values for a fixed set of general capabilities. **Every
look is data**: a new theme is a new JSON file, never new code or CSS.

## The rule

- No code names a theme. No `if (theme === …)`, no `[data-theme="<id>"]` selector, no per-theme
  stylesheet. Code and CSS select on capability values (`data-tb-shape="circle"`).
- The one theme id in code is the fallback, `DEFAULT_THEME_ID` in `ThemeUx.js`.
- `tests/theme-ux.test.js` scans the web apps and the native shell, and fails on any quoted theme
  id outside the theme JSONs, that fallback, tests and translations.
- Theme names carry no trademarks ("Silk", not "macOS"). No Apple or Microsoft logos, icons,
  wallpapers or licensed fonts (SF Pro, Segoe UI); themes use Inter and similar. "Mac-like" in a
  description is fine. What a theme resembles is its `looksLike` data, which the Assistant's
  `setDesktopStyle` matches ("make it look like a mac").

## Where it lives

| Piece | File | Does |
|---|---|---|
| Theme data | `system-ui-server/src/server/defaults/themes/<id>/theme.json` (+ `wallpapers/`) | `id, name, description, looksLike, flagship, default, osPreset, ux, tokens{light,dark}`; manifest v2 adds `wallpaper`, `sounds`, `i18n`. Layout, packaging and wallpaper/sound behaviour: [Themes](../../specs/themes.md). |
| Capability model | `system-ui-server/src/client/core/ThemeUx.js` | `DEFAULT_UX`; `resolveThemeUx` checks every value and drops unknown ones; `themeUxDom` gives data attributes and `--os-ux-*` properties; `windowAnimations` gives the compositor's animations. Pure; used by client and server. |
| Applying it | `client/core/AppearanceManager.js` | Sets the attributes on `<html>` and the properties on every surface (desktop, panels, overlays, app windows). |
| Drawing it | `client/assets/theme-ux.css` | One rule per capability value, loaded on every page after `matugen-themes.css`. |
| Panel layout | `client/core/Presets.js` | The theme picks a preset (`osPreset`): which panels, where, which applets. |
| Window animations, Alt+Tab | `server/helpers/os-config/CompositorAnimations.js` | Writes `[animate]` and the `[switcher]` look in the user's `wayfire.ini`; Wayfire reloads it live. |
| Preinstall | `ThemeService.bundledIds`, `AppCenterService.browseAppMage` | Every theme in the system directory is installed. App Center lists it as built in; install doesn't copy it and uninstall refuses. |

## The capabilities (`ux` in a theme's JSON)

Everything is optional. A missing value is today's plain look (`DEFAULT_UX`), and the defaults
select no rule in `theme-ux.css`.

| Field | Values (default first) | Effect |
|---|---|---|
| `titlebar.side` | `right`, `left` | Which end of an in-shell window's title bar holds the window buttons. |
| `titlebar.buttons` | `["minimize","maximize","close"]` | Which buttons, in what order. `close` is required; a missing button is hidden. |
| `titlebar.shape` | `plain`, `circle`, `square` | Plain icons; fixed-size circles; wide full-height caption buttons. |
| `titlebar.buttonSize` | 22 (10–48) | Button size in px. |
| `titlebar.colors` | `neutral`, `semantic` | Semantic gives close, minimize and maximize their own colours (`--os-ux-button-*`). |
| `titlebar.glyphs` | `always`, `hover` | Symbols always, or only while the group is hovered. |
| `titlebar.closeHover` | `danger`, `none` | Close turns red under the pointer, or not. |
| `titlebar.title` | `none`, `start`, `center` | The window title in single-view windows. |
| `titlebar.height`, `gap` | 0 (0–56), 0 (0–16) | Chrome row height (0: the app's own) and gap between buttons. |
| `dock.magnify`, `magnifyScale` | false, 1.3 (1–1.6) | Icons grow under the pointer; neighbours a little. |
| `dock.indicator` | `dot`, `dots`, `bar`, `none` | Running-app indicator. |
| `dock.bounce` | false | An icon bounces while its app starts. |
| `dock.align` | `auto`, `start`, `center` | Where the icons sit in their row. |
| `dock.appsButton` | `none`, `start`, `end` | An apps button in the dock's own row (a Start button, or show-apps at the end). The panel's separate launcher button steps aside in that panel. |
| `dock.fullHeight` | false | A side dock is one solid strip from edge to edge, not a floating pill. Its tiles are square and centred in the column, icons two thirds of it, running dots on the screen-edge side (the Ubuntu Dock in panel mode). |
| `dock.iconScale` | 0.44 (0.3–0.85) | The icon's size as a share of the dock's row (`--os-ux-dock-icon-scale`). The Mac dock uses 0.7, the Windows taskbar 0.5 (24px on 48px). |
| `dock.tiles` | `wide`, `compact` | `wide`: a panel-height-wide slot per app (the AppMage look). `compact`: the icon plus 16px, 4px apart (macOS dock, Windows 11 taskbar). |
| `launcher.layout` | `grid`, `paged-grid`, `menu`, `fullscreen-grid` | A panel of icons; a full-screen sheet of large icons; a Start-style menu; a full-screen grid. |
| `launcher.align` | `start`, `center` | Where a `menu` opens. |
| `launcher.categories`, `pinned`, `recent` | true, false, false | Category tabs; the dock's pinned apps; the apps last opened from the launcher. |
| `launcher.recommended` | false | Recommended: the files opened most recently (`LauncherRpc.getRecentFiles`), two columns after Pinned (Windows 11 Start). Enter or a click opens one, Space shows Quick Look over the list, the menu opens its folder or removes it. Shown only when Settings > File search > Recent files is on. |
| `launcher.{bg,radius,backdrop,shadow}` | — | The launcher's surface. |
| `panel.{bg,color,border,border-color,radius,shadow,button-color,button-hover-bg,backdrop}` | — | The shell panels' skin. Give `bg` per mode (`{light, dark}`) so the panel follows the mode; a panel is never see-through (alpha at least 0.5). Text and button colours are made readable on `bg` automatically. |
| `panel.buttons`, `verticalAlign` | `default`/`compact`, `center`/`start` | Compact top-panel buttons; side-panel items from the top. |
| `widget.{bg,border-color,radius,shadow,backdrop}` | — | Desktop widgets. |
| `window.{chrome-bg,chrome-border-color,chrome-backdrop,menu-bg,menu-radius,menu-shadow,menu-backdrop}` | — | An in-shell window's title bar material and its menus. |
| `quickSettings.order` | `sliders-first`, `toggles-first` | Sliders above the toggles, or the toggles first (then sliders, then now playing). |
| `quickSettings.sessionRow` | `top`, `bottom` | The battery and session buttons (screenshot, settings, lock, power) at the top or as a footer. |
| `quickSettings.tiles` | `card`, `pill`, `square`, `module` | Toggles as rounded cards that fill with the accent; full pills; square tiles with the icon above a one-line name; neutral modules where only the icon's circle takes the accent. |
| `quickSettings.columns` | 2 (2–4) | Toggles per row. |
| `quickSettings.sliders` | `block`, `cards` | The sliders in one shared block, or one card each. |
| `notifications.calendar` | `side`, `below`, `above` | The calendar beside the notification list (a wide panel), or below/above it in one narrow column. The clock opens this same panel, so there is no "hidden". |
| `notifications.group` | `none`, `app` | One list, or a heading per app (with a count), the app with the newest notification first. |
| `switcher.style` | `flat`, `carousel` | Alt+Tab thumbnails in a flat row, or tilted (30°). Written to `wayfire.ini [switcher]`. |
| `switcher.scale` | 0.85 (0.5–1) | Alt+Tab thumbnail size, as a fraction of the fitted size. |
| `blur` | true | false: no translucency anywhere in the shell. |
| `motion.fast`, `base`, `slow` | — | `"120ms"` etc.: override the theme's `--os-motion-duration-*`. |
| `motion.easing`, `spring` | — | `cubic-bezier(...)` or a keyword: `--os-motion-easing-standard`/`-spring`. |
| `motion.window.{open,close,minimize,duration}` | compositor default | Wayfire `animate`: open/close `none fade zoom fire zap spin`, minimize `none zoom squeezimize`, 80–1000 ms. |

Skin values may be one string or `{ "light": …, "dark": … }`. They are bounded and refuse `;{}<>\`
and comments, so theme data can't escape a declaration.

## Precedence and reduced motion

- The person's own choices win. Their panel layout (`panel.presetMode`) beats the theme's
  preset. Their `animations` settings beat the theme's `motion.window`.
- **Reduce Motion** (Settings → Appearance) turns off dock magnification and bounce, sets the
  window animations to `none`, and `themes.css` already zeroes the motion tokens.
- `CompositorAnimations` rewrites `wayfire.ini` only when the `[animate]` values change. It now
  listens to `appearance` too, so a theme switch changes the window animations.

## What each flagship style picks

| | Silk (Mac-like) | Slate (Windows-like) | Yaru (Ubuntu-like) |
|---|---|---|---|
| Panels (`osPreset`) | `cupertino`: top bar (clock right) + floating bottom dock | `chromeos`: one bottom bar, dock centred | `ubuntu`: top bar + left dock |
| Window buttons | left; close, minimize, maximize; 12px semantic circles; symbols on hover | right; minimize, maximize, close; square caption buttons; close turns red | right; 24px grey circles |
| Title | centred, 38px row | start, 32px row | centred, 40px row |
| Dock | magnify 1.45, one dot, bounce, centred | Start button first, bar indicator, centred | full height, dots, show-apps at the end |
| Launcher | `paged-grid`, no categories, blurred | `menu` centred: pinned, recent, then all apps | `fullscreen-grid` |
| Menus in windows | translucent, 10px, blur | 8px, light shadow | 12px |
| Window animations | zoom / fade / squeezimize, 320 ms | zoom / fade / zoom, 200 ms | zoom / fade / zoom, 250 ms |
| Quick settings | toggles first as neutral modules, 2 per row; one card per slider; session row at the bottom | toggles first as square tiles, 3 per row; session row at the bottom | sliders first, then pill toggles; session row at the top |
| Notification centre | calendar below, grouped by app | calendar below, grouped by app | calendar beside, one list |
| Alt+Tab | flat, 0.7 | flat, 0.85 | flat, 0.75 |

## What Orion takes from each platform

Orion is the default, so it isn't a plain baseline: it turns on the strongest option each style
has, where that option is an improvement and not only a look. The flagship styles keep their own
platform's choices.

| Capability | Orion's value | Taken from |
|---|---|---|
| `notifications.group` | `app`: a heading per app with a count, newest app first, each group folds and clears on its own | Mac and Windows notification centres |
| `notifications.calendar` | `side`: notifications and the month next to each other | GNOME's message tray |
| `launcher.pinned`, `recent` | both on, with categories | Windows Start |
| `dock.bounce` | on: an icon bounces while its app starts | Mac dock |
| `switcher.style` | `flat`, 0.85: live window previews in a row | Windows and GNOME Alt+Tab |
| `quickSettings.tiles` | `card`: a toggle fills with the accent when on, so its state reads at a glance | Windows and GNOME |

In every style, not tied to a capability:

- Quick Settings has now-playing media controls (Mac Control Center), Wi-Fi and Bluetooth lists
  behind each tile's arrow, and a sound output list behind the arrow next to the volume slider
  (Mac, GNOME).
- The notification centre has Do Not Disturb and Clear All.

Not done yet: a search-capable overview (Mac Mission Control / GNOME Activities). It waits for the
workspace switcher rethink.

## The person's choice over the theme's

A capability a person cares about can also be a setting; the theme's value is then the default.
Today that is **Settings › Notifications › Group by app**: `notifications.groupByApp` =
`theme` (follow the desktop style), `on` or `off`. It is in `settings-schema.json` with intents, so
the Assistant changes the same setting (`OSConfigurationRpc.setSetting`).

## What is realistic, and what isn't

- **In our own apps and shell** (every first-party surface): everything above, live, no re-login.
- **Native windows' corners and drop shadows** are drawn by the compositor, outside the page, and
  in-shell app windows have an opaque WebKit background. A theme can't round them yet. That needs
  the compositor (Wayfire decoration or a rounded-corners plugin) plus transparent windows.
- **Server-side decorations** (`wayfire.ini [decoration]`: button order, colours, title font) for
  windows that ask the compositor to decorate them: possible through the same config path, not
  done yet. The skel has two `[decoration]` sections; that needs cleaning first.
- **Third-party GTK apps** follow the GTK theme the style names (`gtkThemeLight/Dark`, icons,
  cursor), not our capabilities. libadwaita apps draw their own title bars and ignore a
  `button_order` they aren't told about.
- **Wine and Waydroid windows** draw their own frames. A theme can't change them.
- **A global menu bar** (Mac) needs a menu contract every app publishes; apps don't have one.

## Follow-up tasks

- Rounded corners and shadows on native windows
- Compositor window decorations from the theme
- Quick settings and notification centre per style (done, see the table above)
- Alt+Tab switcher and overview per style (with the deferred workspace switcher rethink).
  Done: `switcher.style`/`scale` over the options our switcher (appmage-remote) already has. Not
  done: an icon row or a grid needs new layouts in `subsystems/wayfire-remote/src/switcher`, and
  the overview waits for the rethink.
- Mac-style app menu bar and an app menu contract
- Theme sounds
- Per-theme wallpapers from our own artwork
- Start menu recommended files. Done: one recent-files source, `RecentFilesService`,
  over the freedesktop `~/.local/share/recently-used.xbel` that GTK, GNOME and Wine apps already
  write (Windows' recent items and macOS Recents are the same idea: one system list, not per app).
  A file the OS opens (`DesktopAppRegistryService.launchApp` with a file) is added. It is
  permission-aware: hidden paths, key/certificate/password files, the file index's private set
  (`ALWAYS_HIDDEN`) and excluded folders, folders, missing files and anything outside home and
  removable drives are never listed. `file-index.recentFiles` off (Settings > File search, the
  equivalent of GNOME's File History switch and Windows' "Show recommended files in Start") stops
  both adding and showing; **Clear history** removes every file entry and keeps other apps'
  non-file entries. Only `redmond-mica` sets `launcher.recommended`.
- Settings preset list generated from `OS_PRESETS`. Done: `presetChoices()` in
  `Presets.js` (default first, then as declared) feeds Settings > Dock & Panel; names and
  descriptions are translation keys checked in all five languages by `preset-choices.test.js`.
  The Windows 11 centred taskbar preset, missing from the old hand-written list, now appears. A
  saved `presetMode` that is no longer a preset shows as Custom, which is how it already behaved.
- Snapping, tiling and layouts: see [Window placement, tiling and layouts](window-placement-tiling-and-layouts.md)

## Look-and-feel round 2

Shared fixes behind every style; no per-theme special cases.

- **Icon contrast.** Panel, dock and tray icon colours reach at least 4.5:1 against the panel surface (3:1 until the top bar followed the light/dark mode) in every theme and mode. That covers the theme's own colours, the accent, a colour the person picks, and the status colours (mute, microphone, camera, remote). `appearance/IconContrast.js` composites `--os-panel-bg` over `--os-surface-0`. A colour that already passes is left as chosen; one that fails is darkened or lightened just enough to pass. Tested in `tests/panel-icon-contrast.test.js`.
- **Overlay text.** Text on a theme surface uses `--os-text-primary`/`--os-text-secondary`. `--os-on-color` is only for text on an accent or status fill.
- **Window controls side.** `.oas-window-controls` pushes itself to the end of the title bar. The theme's `data-titlebar-side="left"` moves the controls to the start. This holds in every window size and mode (normal, compact, mini), because it no longer depends on the drag spacer, which is hidden in narrow and mini windows.
- **Shortcut placement.** A shortcut (Super for the launcher, Quick Settings, notifications, tasks) opens its surface where a click on the applet does. The shortcut sends no fixed edge or region; the overlay finds the applet in the panel layout of the current style.
- **First frame.** An app window, and the browser's new tab, paints the cached theme's `--os-surface-0` before any stylesheet loads. With nothing cached, it follows the system preference. The native shell also updates GTK's dark preference on `set-theme`, so new windows and their "Opening application…" loader follow the mode.
- **Images.** In WebKitGTK 2.54, an image that finishes loading inside a rounded `overflow: hidden` ancestor may not be drawn until hover. Every loaded `<img>` gets its own compositing layer (`img.os-img-layer`, `core/ImagePaintFix.js`). Icon SVGs must not contain `<filter>`.
- **Launcher pins** are the launcher's own list (`launcher-apps.pinnedAppIds`), apart from the dock's pins, like Start pins and taskbar pins. On first read the list is seeded from the dock's pins, which the Pinned section showed before.
  - Every app has a menu: right-click, long press, or Menu / Shift+F10.
  - The menu offers Open, Pin to/Unpin from launcher, Add to/Remove from dock, and App info.
  - Drag a pinned app onto another to reorder.
  - Styles with no Pinned area (`ux.launcher.pinned` unset, as in Ubuntu and macOS) keep only the dock entries.
  - For the Assistant: `LauncherRpc.getPinnedApps` and `setAppPinnedInLauncher`. `DesktopWindowRpc.getPinnedAppIds` and `setAppPinned` remain the dock.

### What each OS style matches (December 2026)

- **Windows 11 25H2** (`redmond-mica`, preset `windows11`):
  - The taskbar is at the bottom: Start (the panel's launcher button), Task View (workspaces), then the pinned apps, centred (before, Start was the dock's own button and Task View came after the apps). Background tasks sit on the left.
  - The tray, Quick Settings and the clock sit on the right, with the clock last.
  - The Start menu is a centred menu with Pinned and Recommended. Its pins are the launcher's own, separate from the taskbar's.
- **macOS 26 Tahoe** (`cupertino-silk`):
  - The menu bar is a frosted, translucent strip that follows the mode (a transparent bar left its glyphs unreadable on the wallpaper in light mode).
  - The dock is a floating glass shelf that covers only the icons. Magnification is off and bounce is on, as macOS ships.
  - The Apps launcher is a frosted full-screen grid, centred, in both modes.
- **Ubuntu 25.10 / 26.04, GNOME 49 + Yaru** (`yaru-ubuntu`):
  - The top bar follows the mode (light grey in light mode, black in dark), with the apps button and then the workspace indicator on the left (a wide pill for the current workspace, dots for the rest, in the bar's text colour: `ux.workspaceIndicator: "mono"`) and the clock in the centre.
  - The full-height dock is on the left, with no show-apps button: the top bar's apps button is the only launcher (a deliberate choice, reversing an earlier plan).
  - Yaru colours: the dark surfaces are neutral greys (#2c2c2c), not aubergine, and the accent is Ubuntu orange #e95420.
- **Placement:** every panel surface opens beside the applet that opens it, on the panel that holds it, whether from a click, a shortcut or the Assistant (`core/SurfacePlacement.js`). When the dock has its own apps button, the launcher opens from the dock.
- **Minimize** slides toward the panel that holds the dock, as the style shows it. Before, it used the raw panel setting, which sent windows to the top on bottom-taskbar styles.
- **Assistant glow in light mode:** the same ring, strength and breathing, in deeper tones of the accent.

## Look-and-feel round 3

- **A style's panel layout is shown as written.** The panel used to add the launcher, workspaces, tasks and cloud sync to the left of any non-custom panel and reorder them. That put a second launcher on Ubuntu's top bar and kept Windows' Task View after the apps. It now only does that for a persisted layout with no style behind it.
- **Panels follow the mode, and their text reads on them.** `ThemeUx.panelContrastTokens()` gives the panel colour as the theme paints it (`ux.panel.bg` for the mode). Panel text (`--os-ux-panel-color`), button colours and every panel icon colour are checked against that colour, not the mode's default panel. A theme that keeps one panel colour in both modes (Platinum) still gets readable text and icons.
- **Applet pills** (the system monitor) are a tint of the panel's own text colour (`color-mix(in srgb, currentColor …)`), never a surface colour, so they sit in any panel in either mode.
- **Launcher measures.** `.os-launcher` carries `--os-launcher-pad-inline`, `--os-launcher-col`, `--os-launcher-col-gap`, `--os-launcher-row-gap` and `--os-launcher-max`. The pinned, recent and all-apps grids all use them, so their columns line up; layouts change the measures, never one grid's columns. The scroll area reaches past the inline padding, so the scrollbar sits at the launcher's edge.
- **The launcher is never see-through.** It is its own layer-shell surface, so `backdrop-filter` has nothing to blur, and any translucency showed the windows behind it crisply (at 0.94 alpha they were plainly readable on the VM). Its fill is drawn over the mode's solid `--os-surface-0` (which every theme keeps opaque).
- **Sidebar corners come from the kit.** Every app sidebar is `.os-sidebar`; no app or shared stylesheet gives one its own radius. A legacy unlayered `.settings-sidebar` rule in `styles.css` rounded Settings' sidebar (and padded it) over the kit's layered rule; it is gone. Guarded by `tests/sidebar-one-kit-rule.test.js`.
- **Cached themes refresh.** A surface paints its cached theme first, then takes the server's copy once per page (`AppearanceManager.syncWithServer`). Before, a theme updated under the same id never reached a surface that had it cached.
- **A floating dock panel has no edge line.** `.panel-bottom .os-panel`'s top border no longer draws a full-width hairline over the Mac dock.
- Tests: `tests/panel-follows-mode.test.js`, `tests/launcher-round3.test.js`, `tests/sidebar-one-kit-rule.test.js`, `tests/os-styles-round2.test.js`.
