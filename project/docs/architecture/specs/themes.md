---
schemaVersion: 1
id: architecture/specs/themes
title: Themes
description: What a desktop theme (style) is - colour tokens, layout, its own wallpaper set and sound set - where bundled and installed themes live, how the dynamic default background follows the style (its pictures for light and dark, its interval, or its online provider) without overriding a person's own choice, and what is built now versus later.
guide: architecture
version: 0.2.1
created: 2026-12-16T13:00:55.517Z
updated: 2026-12-17T09:00:00.000Z
tags: [themes, appearance, wallpaper, sounds, store, first-run]
links: [architecture/design/ui/theme-capabilities, architecture/specs/first-run-experience-and-connectivity, architecture/specs/app-packages-format-install-and-updates]
last_updated: 2026-12-17
maturity: preview
---
# Themes

A theme (shown to people as a **style**) is one folder of data: colour tokens, layout and UX values
([Theme Capabilities](../design/ui/theme-capabilities.md)), and since manifest v2 its own wallpaper
set and sound set. No code names a theme; every look is data. This spec is the one home for the
theme manifest, where themes live, and how the wallpaper and sounds follow the style. The analysis
behind it is the 2026-12-16 themes audit (sounds, wallpapers, a Christmas theme).

## 1. Decisions (2026-12-16)

1. **Bundled in the image, exactly five:** Orion (`orion`, the default), Slate (`redmond-mica`,
   looks like Windows), Silk (`cupertino-silk`, looks like a Mac), Yaru (`yaru-ubuntu`) and
   Synthwave (`synthwave`).
2. **Moved to the App Store:** Crystal (`aero`), Lumen (`lumen`), Nordic Frost (`nordic-frost`) and
   Platinum (`platinum`). They install through the signed creation/Store pipeline
   (`AppStoreService.install` → `CreationPackages.installExtension` → `CreationService.install` →
   `ThemeService.installTheme`). A person whose current style is one of them keeps it (§6).
3. **Themes carry their wallpapers** (and sounds). Selecting a style applies its default wallpaper
   unless the person chose their own picture; a personal choice is never overridden (§4).
4. **Settings › Background shows the active style's set first**, then the other bundled sets.
5. **One home for the default picture:** the default wallpaper is the first item of Orion's set.
   The greeter, lock screen and a fresh desktop all show it, offline, with nothing downloaded.

## 2. Manifest v2 (`theme.json`)

v1 (tokens, `ux`, `osPreset`, GTK/icon/cursor names) stays valid; v2 adds optional fields.

```jsonc
{
  "schemaVersion": 2,
  "id": "orion", "name": "Orion", "osPreset": "orion", "ux": {…}, "tokens": {"light": {…}, "dark": {…}},
  "i18n": { "es": { "name": "Orión", "description": "…" } },   // optional translated name/description
  "wallpaper": {
    "kind": "images",                       // "images" (its pictures) or "provider" (§4.1); "dynamic" is reserved (§2.2)
    "mode": "slideshow",                    // "slideshow"; "single" (older themes) reads the same; "time-of-day" reserved
    "intervalMinutes": 30,                  // optional: how often Follow theme changes the picture (§4.1)
    "provider": { "source": "bing" },       // kind "provider" only: bing | nasa | wallhaven | picsum, optional "query"
    "items": [                              // 1..32 items (0..32 for a provider: its offline pictures); the FIRST is the style's default
      { "id": "orion-aurora", "name": "Orion Aurora",          // name is a translation key
        "file": "wallpapers/orion-aurora.webp",                // the still, used in both modes
        "light": "wallpapers/…", "dark": "wallpapers/…",      // optional light/dark pair
        "tone": "dark",                                        // without a pair: the mode it suits ("light" | "dark")
        "credit": "AppMage", "licence": "LicenseRef-AppMage" }
    ]
  },
  "sounds": {                               // freedesktop sound-naming names → file, or null = silent
    "message-new-instant": "sounds/message.oga",
    "trash-empty": null
  }
}
```

### 2.1 Checks (`checkTheme` and `checkThemeAssets`, `ThemeService.js`)

- JSON: the existing rules (id, name, tokens, contrast, no URLs or script, 256 KB) plus:
  `wallpaper.kind` is `images` or `provider`; `mode` is `slideshow` or `single`; each item has a
  unique id (`[a-z0-9-]`), a name (1-64 characters) and a `file`; `light`/`dark` are optional;
  `tone` is `light` or `dark`. A `provider` names a `source` the Background panel offers (bing, nasa,
  wallhaven, picsum) and may have no items. `intervalMinutes` is a positive number; outside 5 to
  10080 minutes (1440 to 10080 for a provider) it is a warning that says the value it is used as.
- Paths are relative inside the theme folder: no leading `/`, no `..`, no URL, only
  `[A-Za-z0-9._/-]`. Wallpapers live under `wallpapers/`, sounds under `sounds/`.
- Sound names follow the naming-spec charset `[a-z0-9-]`; a name that is not a freedesktop name
  must start with `appmage-`. A value is a path or `null` (silent).
- `i18n`: language keys (`es`, `pt-BR`), each with an optional `name` (≤ 64) and `description` (≤ 280).
- Files (`checkThemeAssets`, at install): each referenced file exists, is a regular file (no
  symlink), and its type is checked **by its first bytes**, never by its name:
  pictures JPEG, PNG, WebP or AVIF, at most **12 MB** each; sounds Ogg (Vorbis/Opus) or WAV, at most
  **1 MB** each (`phone-incoming-call` up to **4 MB**); the whole theme at most **48 MB**.
  The old 256 KB per-file cap now applies only to `theme.json`.
- Later (not built): pixel-size limit (3840 px long edge), loudness (-20 LUFS) and length checks via
  a shared Studio analysis helper; required licence per item (a warning today).

### 2.2 Reserved, not built

- `wallpaper.kind: "dynamic"` with `generator`, `params` and a required `still` (the analysis §8:
  a fixed catalogue of our own generators, rendered by one desktop component). `checkTheme` refuses
  it today with "not available yet", so no theme ships one before the renderer exists.
- `wallpaper.mode: "time-of-day"` with a `schedule`, and `lock` / `login` item ids. Refused today
  with the same message. (`slideshow` and `intervalMinutes` are built: §4.1.)
- `fonts`. Not read.

## 3. Where themes live

| What | Where | Notes |
|---|---|---|
| Bundled themes (the five) | `system-ui-server/src/server/defaults/themes/<id>/theme.json` + `wallpapers/` (+ `sounds/`) + `thumbs/` (§3.1) | In the image under `/usr/share/appmage/web-runtime/apps/system-ui-server/…`; `just sync -a` updates it with the app. The only bundled location: the old `/usr/share/appmage/themes` (only read when present, never shipped) is retired. |
| Store themes' manifests | `system-ui-server/src/server/defaults/themes-store/<id>/theme.json` + `listing.json` | **Not listed and not installable from here.** In the image only so a person already using one keeps it (§6); the Store package is built from the same file (§7). |
| Installed themes (per person) | summary `~/.config/appmage/themes/<id>.json` (the picker reads it) + files `$XDG_DATA_HOME/appmage/themes/<id>/` (`theme.json`, `wallpapers/`, `sounds/`) | The verified-asset path (`DesktopAssets`) still holds `theme.json` for signed Store installs; the folder holds the checked binaries. Removing the theme removes both. |

`ThemeService` scans the person's themes first, then the bundled folder. A bundled id can never be
shadowed by an old App Center copy.

Files are served at `/assets/themes/<id>/<path>`; only paths the manifest lists are served
(`ThemeService.themeAssetFile`), asynchronously, with the type from the first bytes.

### 3.1 Pickers and performance

The wallpapers are full size (up to 3840 px, about 350 KB of WebP each). A picker never shows them:
a Settings › Background tile is about 114 × 60 CSS px and the preview 320 × 180. Measured on the
dev VM on 2026-12-16, the old tiles (CSS backgrounds of the 30 full pictures) fetched about 10 MB and
WebKit spent 3.5 to 5.4 s decoding them, with single frames of up to 4.5 s, every time the panel
opened.

- **Thumbnails.** Each picture has one derivative, at most `THUMB_WIDTH` (640) px wide, WebP,
  at most `THUMB_MAX_BYTES` (96 KB; the bundled ones are 2 to 5 KB). `ThemeRpc.listWallpaperSets`
  gives every item `url` (the picture; what a choice stores) and `thumb`
  (`<url>?thumb=1&v=<size-mtime>`). `helpers/theme-thumbnails.js` is the one home of this:
  - **Bundled themes ship theirs** in `<theme>/thumbs/<name>.webp` with `thumbs/index.json`
    (`{width, items: {<picture path>: {thumb, source: <sha256>}}}`), made by `just theme-thumbs`
    (ffmpeg; only changed pictures are redone). The index is only trusted for bundled themes. A
    test fails when a bundled picture has no fresh thumbnail, so the first open after boot (the
    live session too) makes nothing.
  - **Every other theme** (installed, Store, kept from the Store) gets its thumbnails made on first
    request by an ffmpeg child process at low priority (at most two at a time, one run per file
    however many requests), kept in `$XDG_CACHE_HOME/appmage/theme-thumbs/<id>/`, named by the
    source's path, size and modification time. Installing or removing the theme drops them. When
    one cannot be made, the full picture is sent; the tile still shows.
- **Caching.** A request with `v=` is answered `Cache-Control: public, max-age=31536000,
  immutable` (the version changes with the file); an unversioned picture URL keeps one hour.
- **Manifest reads.** `ThemeService.scanThemes()` reads the manifests once and keeps them until a
  folder changes (stats of the bundled folder, each bundled `theme.json` and the person's themes
  folder), checked at most once a second and shared by concurrent callers; install and remove drop
  it at once. Before, every set and every picture request re-read and re-parsed every manifest
  (`listWallpaperSets` 54 ms and 30 picture requests 77 ms on the host; now 4 ms and 12 ms).
- **Client.** Tiles are `<img loading="lazy" decoding="async" width height>` of the thumbnail in a
  fixed 60 px box (no layout shift); the preview uses the thumbnail for cover, contain and stretch
  and the real picture only for centre and tile, which show real pixels. The Background panel
  asks for its two reads (`WallpaperRpc.getWallpapers`, `ThemeRpc.listWallpaperSets`) at once.
  Measured on the dev VM: 30 thumbnails decoded in about 0.2 s with no frame over 0.17 s, against
  4 to 5.3 s and a 3.6 to 4.5 s frame for the full pictures.
- The desktop menu's "Change Background" opens Settings straight on the Background panel
  (`DesktopAppRegistryRpc.launchApp {tab: "background"}`).
- No synchronous file system calls on these paths (tested).

## 4. Wallpaper follows the style

- `wallpaper-state.config.type` gains **`"theme"`**: "use the style's wallpaper", one still picture
  of the style. Since 2026-12-17 it is a choice, not the default: the default is Follow theme
  (§4.1), which cycles the same pictures. With it, the shown
  picture is resolved on every read from the active style (`appearance.themeId`) and mode
  (`appearance.theme`): the chosen item (`config.value`, an item id; empty = the style's first item),
  its `light`/`dark` variant, else its `file`. A style with no `wallpaper` (v1) shows the default
  style's default picture.
- **A personal choice is never overridden.** Choosing a picture, colour, gradient or rotation stores
  `type: image|color|gradient|dynamic`; switching style then leaves it alone. Choosing a picture
  from the style's own set in Settings keeps `type: "theme"` with that item's id, so the next style
  switch moves to the new style's default again. A stored config written before this change is a
  choice and is kept; only "nothing stored" follows the style. (Superseded for defaults nobody
  chose by §4.1 `isDefaultConfig`.)
- When the style or the mode changes and the desktop follows the style, `WallpaperService` emits
  `desktop-wallpaper-changed` (it listens to `appearance` changes through
  `OSConfigurationService.onChange`). Nothing is copied or downloaded.
- **Greeter and lock:** system-wide; the default is `/assets/wallpaper.jpg`, served from the default
  style's default picture (`helpers/default-wallpaper.js` resolves it from Orion's manifest; there is
  no second copy of the file). Only bundled themes can style the greeter (homed homes are unreadable
  before login).
- **Settings › Background:** the "Image" tab lists the active style's set first ("Style
  wallpapers"), then every other bundled set, each with its translated name, all from
  `ThemeRpc.listWallpaperSets` (one source; no hard-coded preset list). The "Use the style's
  wallpaper" choice returns to `type: "theme"`.
- To change the default picture: reorder Orion's `wallpaper.items` (the first is the default).
  Provisional default: `orion-aurora` (final pick pending).

### 4.1 The dynamic default: Follow theme

The dynamic background is the default. It cycles the theme's backgrounds unless the person picks a
different provider or the theme supplies only provider config, and it follows light and dark mode. The static style picture above stays available as a
choice (Image tab, "Use the style's wallpaper"); it is no longer the default.

- **The default is dynamic.** `DEFAULT_WALLPAPER_CONFIG` is `{type: "dynamic", dynamicConfig:
  {source: "theme"}}`: **Follow theme**, the first entry of Settings › Background › Dynamic ›
  Source Provider, selected for anyone who never chose. It shows the active style's own pictures
  (`ThemeService.wallpaperCycle`), or the style's online provider when the style names only that.
- **Light and dark.** In each mode only the pictures that suit it are cycled
  (`helpers/theme-files.js cycleItems`): an item with a `light`/`dark` pair shows the mode's
  variant; any other item shows when its `tone` is the mode (an item without `tone` suits both);
  a file is shown once. When nothing suits the mode, every picture is used (never blank). A mode
  or style change shows the new list's picture at once: the current item when it is in the list
  (a pair switches variant), else the list's first. Bundled styles tag every picture (measured
  luminance below 0.5 = dark), and a test fails on an untagged bundled picture.
- **Order and position.** Manifest order, wrapping round. The position (`wallpaper-state.follow`:
  style, item id) is the only thing stored; the picture is resolved on every read, so a style or
  mode change needs no write. A new desktop starts on the first picture and keeps it a full
  interval (no jump at the first login).
- **Interval.** The person's own (Settings, `dynamicConfig.intervalMs`) > the style's
  `wallpaper.intervalMinutes` > the OS default **30 minutes**, clamped to 5 minutes..7 days for
  pictures and 1..7 days for an online provider (`followInterval`). 30 minutes is the usual
  slideshow pace (long enough not to distract, short enough to be seen changing in a working
  session), and the old 1-day/1-week choices made a "dynamic" desktop look static. The bundled
  styles say 30. Settings lists "From theme: 30 min" (or "Default: 30 min" when the style names
  none) first, then 10 min, 15 min, 30 min, 1 hour, 3 hours, 1 day, 1 week (1 day and 1 week for a
  provider); choosing the first entry, or "Use the theme's interval", drops the person's own.
- **Provider styles.** `kind: "provider"` names a source. Follow theme then fetches one picture per
  interval (at least a day apart) while online, through the same deadline-bound download as the
  other sources, and Settings says so: "This theme's pictures come from {provider}: one download a
  day, about 1 MB." Offline (the one connectivity signal, `OnlineGate`) it shows the style's own
  pictures, or the default style's, and Settings says "Offline: showing the theme's own pictures
  until the connection is back."; the skipped download runs once on reconnect. No bundled style
  names a provider, so a fresh system downloads nothing (first-run spec, no silent downloads).
- **Next background** (desktop menu, `wallpaper change`, `WallpaperRpc.changeDesktopWallpaper`)
  moves Follow theme to the next picture of the list (the provider's next picture for a provider
  style) and restarts the interval. It stays Follow theme: not a choice, nothing switched to a
  still. A described change ("something calm and dark") is a choice and sets that picture.
- **A choice always wins.** Every save from Settings stores `chosen: true`. A stored config that is
  a default nobody chose reads as Follow theme (`isDefaultConfig`): nothing stored; `type: "theme"`
  with no item; `type: "image"` of `/assets/wallpaper.jpg`; and the dynamic default shipped before
  themes (Wallhaven "nature" over `/assets/wallpaper.jpg`, which 0.2 saved on the first rotation).
  Anything else (a picture, colour, gradient, a style item, another provider or query) is kept,
  and style or mode changes never touch it. Choosing Follow theme again returns to it. Judgement
  call: a 0.2 person who deliberately picked Wallhaven with exactly the shipped "nature" settings
  cannot be told apart from the default and moves to Follow theme.
- **No stall on change** (slow disks and CPUs). The desktop (`WallpaperCrossfade`):
  - asks for a theme picture at the screen's size, `?w=` 1280, 1920 or 2560, the smallest that
    covers the output (the original above that). The server makes each copy once with ffmpeg at
    low priority into `$XDG_CACHE_HOME/appmage/theme-screens/<width>/` (the thumbnail store, §3.1);
  - fetches and decodes it off the main thread (`HTMLImageElement.decode()`) while the old picture
    stays, keeps the decoded image referenced, and drops a change overtaken by a newer one;
  - fades it in over 1.2 s on its own layer (opacity only), or shows it at once when motion is
    reduced (Appearance › Reduce motion, or the system's `prefers-reduced-motion`);
  - fetches the next picture (`desktopFollow.next`) ahead at low priority, so the next change reads
    from the cache (versioned URLs are cached for good).
  Saving Background settings no longer reloads the desktop page; the desktop gets
  `desktop-wallpaper-changed`. No synchronous file system calls on these paths.
- **Readable icon labels on any picture.** When a picture shows, the desktop
  measures its tone from the decoded image (a 32 x 18 copy; mean luma 0.5, the manifests' `tone`
  threshold); a colour or gradient from its colour stops. `.os-desktop[data-wallpaper-tone]` then
  gives every desktop icon label a soft pill and a halo: light text on a dark scrim over a dark
  picture, near-black text on a light pill over a light one (OsDesktopRoot CSS, shell tokens).
  The whole picture is measured, not only the area under the icons: the pill keeps a label
  readable where a picture is lighter or darker locally.
- **Lock and login.** The lock screen shows the signed-in person's desktop picture (decoded before
  it shows) while the login screen is on its default; an administrator's own login-screen picture
  shows on both. The login screen (greeter) reads no person's style: its default stays the default
  style's first picture, still, and its Background selector has no Follow theme.
- **What Settings shows.** `WallpaperRpc.getWallpapers` returns `desktopFollow` (`count`, `mode`,
  `showing`: theme | provider | fallback | default, `provider`, `offline`, `interval {ms, from}`,
  `next`), and the Dynamic panel says it in words ("Cycles 11 of the theme's wallpapers for dark
  mode."), all translated.

## 5. Sounds (contract for the sound worker)

- `ThemeService.themeSound(event, { themeId })` → `{ event, file, source }`:
  `source: "theme"` with an absolute `file` when the active (or given) style maps the event;
  `source: "silent"` with `file: null` when the style maps it to `null`; `source: "default"` with
  `file: null` when the style says nothing, meaning **use the default AppMage set for this event**.
  Lookup tries the exact name, then strips trailing `-segments` (`message-new-instant` →
  `message-new` → `message`), the freedesktop fallback reduced to the style.
- `AudioEngineService.playEvent` (built with the sound work) calls it, then its default
  set, then plays nothing. Gating (event/feedback switches, focus mode, Reduce Sounds) lives there.
- No bundled style ships sounds yet; the default set comes from the sound work.

## 6. Moving four styles to the Store: people already using one

On session start `ThemeService.keepMovedTheme()` checks `appearance.themeId`. When it is one of the
Store themes and the person has no installed copy, it installs the manifest from `themes-store/`
into their themes (as a local install) so the desktop looks exactly as before and the style stays
listed and removable. Nothing changes for anyone else; a later Store install of the same id replaces
the copy. The App Center's curated (unsigned) catalog no longer offers a theme that is not bundled:
`SystemSource` hides such entries unless the person already has them, so no "Install" button fails.

## 7. Store packages (production step, not done from the repo)

The packages are prepared from `themes-store/<id>/` (`theme.json` + `listing.json`); publishing needs
the AppMage publisher account:

1. On a dev instance signed in to the AppMage publisher Store account, for each id: create the
   creation project (`os-cfg create new` with kind `theme`, that id and name), copy
   `themes-store/<id>/theme.json` into its `creation/` folder, then
   `os-cfg create publish theme-<id>` with the listing's description and category.
2. Accept the submissions in the Store review on the production server (operator).
3. Remove `theme.aero`, `theme.nordic-frost`, `theme.platinum` from the curated catalog in
   OSPortal (`MageLink/src/server/services/PublicHttpService.js`) and redeploy.

## 8. Built now vs later

| Built now (wallpaper slice) | Later |
|---|---|
| Manifest v2 `wallpaper` (images or provider, slideshow, tone, intervalMinutes), `sounds`, `i18n` and their checks | Dynamic wallpaper renderer and `kind: dynamic` (analysis §8, the Christmas theme needs it or a still set) |
| Folder layout, asset serving, install/remove with files | Time-of-day; a cycling login screen |
| Follow theme as the dynamic default (§4.1): light/dark lists, interval precedence, provider styles, Next background, screen-sized decoded crossfade, lock follows the desktop | |
| `type: "theme"` style picture (the default until §4.1), follows style and mode, never over a choice | Custom-theme content sync between machines ("style X isn't on this computer" message) |
| Settings › Background: style set first, then bundled sets, translated names | Appearance style cards with wallpaper previews; "Make my own…" with image/sound slots |
| `themeSound()` resolution contract | `AudioEngineService.playEvent`, default sound set, Sound settings (sound work) |
| The five bundled styles, four moved with migration | `style` / `sound` os-cfg CliGroups and `wallpaper use-style` (one CliGroup each, parity test) |
| | Christmas theme on these packages |

## 9. First-run checklist answers (first-run spec §7)

1. Live session, offline, captive portal, signed out: Orion's default picture from the image on the
   greeter, lock and desktop; nothing is fetched.
2. No own probe: wallpapers that follow a style never touch the network, except a provider style
   (none bundled), which uses the one connectivity signal, says it downloads, and shows its own
   pictures offline (§4.1).
3. No waits are added.
4. Wallpaper names are translation keys in the five dictionaries; install errors are exact.
5. To be checked on a live boot of the dev image.
