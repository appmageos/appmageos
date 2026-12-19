---
schemaVersion: 1
id: architecture/design/ui/ui-kit
title: UI Kit
description: One look for each kind of element (sidebar, list row, toolbar, tabs, buttons, fields, cards, page header) in every first-party app and shell surface, driven only by tokens so themes and Settings restyle all of them at once.
guide: architecture
version: 0.1.0
created: 2026-12-06T00:00:00.000Z
updated: 2026-12-06T00:00:00.000Z
tags: [ui, theming, tokens, typography, sidebar, consistency]
links: [architecture/design/ui/ui-token-consistency]
last_updated: 2026-12-06
maturity: planned
---
# UI Kit

The same kind of element looks the same in every first-party app and shell surface. Its font,
size, weight, row height, padding and states come from `--os-*` tokens, so a theme or a
Settings › Appearance change reaches every app at once. This builds on
[UI Token Consistency](ui-token-consistency.md), which made every value a token; the kit makes
the same element use the same tokens.

## Why

On 2026-12-06 Settings, Files and Resources were open side by side, and their sidebars all differed:

| Sidebar | Item font | Heading | Row |
|---|---|---|---|
| Settings | Outfit 14px / 500–600 | Outfit 12px / 800 | 41px |
| Files | Noto Sans 13px / 400 | Outfit 12px / 700 | 36px |
| Resources | Noto Sans 18px | none | 40px |

The causes:

- Every app root (`.oas-root`, `[data-theme]`, several app roots and shell overlays) set the
  theme's **display** font on all text.
- Buttons don't inherit fonts by default, so they fell back to the browser's system font.
- Each app then wrote its own sizes, weights and row heights.

## Fonts

- **UI font** (`--os-font-ui`): the Settings › Appearance UI font (`--os-font-family`). It is
  used for all text and controls: app roots, `[data-theme]`, the panel and the shell overlays.
- **Display font** (`--os-page-title-font`, which is the theme's `--os-font-display`): used
  only for page titles (`h1`, `h2`, `.os-page-title`).
- Kit headings (`.os-sidebar-heading`, `.os-section-title`) keep the UI font even when they
  are `h2`.
- Three full-screen surfaces keep the display font: the lock screen, the greeter and the
  avatar's speech bubble.
- A theme that wants its font on every control can set `--os-font-ui`. That overrides the
  user's UI font choice, so none does today.
- Form controls inherit the page's font
  (`:where(button, input, select, textarea) { font-family: inherit; font-size: inherit }`).

## Where it lives

- **Tokens:** `system-ui-server/src/client/assets/themes.css`, in `@layer tokens`.
- **Classes:** `system-ui-server/src/client/assets/framework-base.css`, in `@layer base`.
  framework-base.css loads before themes.css, so it declares the same layer order first.
- **Who wins:** an app's own rules and the theme overrides (both unlayered) win over the kit.
  So an app that adopts a class must remove its own font, size, weight, height, padding and
  state rules for that element, or it keeps its old look.

## Tokens

| Token | Default | |
|---|---|---|
| `--os-font-ui` | `var(--os-font-family, "Noto Sans", sans-serif)` | Settings UI font |
| `--os-space-1` … `--os-space-8` | 4, 8, 12, 16, 20, 24, 32px | `--os-space-xs/sm/md/lg/xl` alias 4/8/12/16/24 |
| `--os-sidebar-width` | `clamp(180px, 22vw, 260px)` | |
| `--os-sidebar-bg` | `--os-surface-1` | |
| `--os-sidebar-padding` / `-gap` / `-section-gap` | 8px / 2px / 16px | |
| `--os-sidebar-item-font` | `--os-font-ui` | |
| `--os-sidebar-item-size` | `--os-text-sm` | 13px at the default 14px UI size |
| `--os-sidebar-item-weight` / `-weight-active` | 400 / 500 | |
| `--os-sidebar-item-height` | `calc(var(--os-text-sm) * 2.6)` | 34px at default; grows with the font size |
| `--os-sidebar-item-pad-x` / `-gap` / `-radius` | 12px / 8px / `--os-radius-sm` | |
| `--os-sidebar-item-color` / `-icon-color` / `-icon-size` | text primary / text secondary / 1.15 × item size | |
| `--os-sidebar-item-hover-bg` / `-active-bg` / `-active-color` | `--os-hover-bg` / `--os-active-bg` / `--os-active-color` | |
| `--os-sidebar-heading-size` / `-weight` / `-color` | `--os-text-xs` / 600 / text muted | |
| `--os-sidebar-heading-transform` / `-spacing` | uppercase / 0.06em | |
| `--os-list-row-height` / `-size` / `-pad-x` | `calc(var(--os-text-base) * 2.6)` / `--os-text-base` / 12px | |
| `--os-toolbar-height` / `-gap` / `-pad-x` | `calc(var(--os-text-base) * 3.15)` / 8px / 12px | |
| `--os-tab-size` / `-weight` / `-height` | `--os-text-sm` / 500 / 2.6 × size | |
| `--os-button-font` / `-size` / `-weight` / `-height` / `-pad-x` / `-radius` | UI font / `--os-text-sm` / 500 / 2.6 × size / 12px / `--os-radius-sm` | |
| `--os-field-size` / `-height` / `-radius` / `-bg` | `--os-text-sm` / 2.6 × size / `--os-radius-sm` / `--os-surface-0` | |
| `--os-card-bg` / `-radius` / `-pad` | `--os-surface-1` / `--os-radius-md` / 16px | |
| `--os-page-title-font` / `-size` / `-weight` | display font / `--os-text-xl` / `--os-font-heading-weight` | |
| `--os-page-subtitle-size`, `--os-section-title-size` / `-weight` | `--os-text-sm`, `--os-text-md` / 600 | |

A theme restyles a piece by overriding its tokens. For example, a solid accent selection is
`--os-sidebar-item-active-bg: var(--os-accent); --os-sidebar-item-active-color: var(--os-on-accent)`.

## Classes

| Class | For |
|---|---|
| `.os-sidebar`, `.os-sidebar-section` | The column and its groups. Never scrolls sideways. |
| `.os-sidebar-heading` | A group's heading. |
| `.os-sidebar-item` | One row: icon, label (a `span` or `.os-sidebar-label`, which ellipsizes), optional `.os-sidebar-badge`, which hides when empty. Selected is any of `.active`, `[aria-selected="true"]`, `[aria-current]` or `[data-active="true"]`. Put the full name in `title` so ellipsized names stay readable. |
| `.os-list-row` | A row in a list or table-like view. |
| `.os-toolbar` | A row of controls above content. |
| `.os-tabs`, `.os-tab` | Underlined tabs. |
| `.os-button` (`-primary`, `-danger`, `-ghost`, `-sm`) | Text buttons. Icon buttons stay `.os-icon-btn`. |
| `.os-field` | Text inputs, selects and textareas. |
| `.os-card` | A raised group of content. |
| `.os-page-header`, `.os-page-title`, `.os-page-subtitle`, `.os-section-title` | Page and section headings. |
| `.os-ui-root` | A surface root that isn't an app shell: UI font, base size. |

The older `.os-nav-item` and `.os-section-label` now read the same sidebar tokens.

Keyboard focus is the single ring at the top of framework-base.css, for every button, tab and
item. Fields show it on focus.

## Migrated

Sidebars on the kit classes:

- Files (places)
- Settings
- Resources
- Media
- Machines
- Contacts
- Chat
- Mail
- the file chooser dialog

The Assistant's two-line thread list uses the sidebar tokens instead of the classes.

These switched to the UI font:

- the app shell root (`.oas-root`)
- `[data-theme]`
- the panel
- the launcher, Quick Settings, Notification Center, context menu, system overlay and the
  browser's transient panel

Buttons, fields, cards and tabs in every app take the kit's tokens (2026-12-06, 266 values in
59 files). Each app keeps its own class names and layout, but a text button's font, size, weight,
height and corners are `--os-button-*`; a field's are `--os-field-*`; a card's corners are
`--os-card-radius`; a tab's size and weight are `--os-tab-*`. Bootstrap's `.btn`, `.form-control`
and `.form-select` (themes.css) take the same tokens, and dropdown items follow the theme in light
mode (they were always dark).

These keep their own shape on purpose: round or square icon buttons, the calculator keys, the
phone dial pad, the Assistant's voice controls, window and dock buttons, Quick Settings tiles, and
inputs with a display size (search boxes on the new-tab page, the calculator display). The lock
screen and greeter keep their own look.

White highlights over wallpaper, notes and media (desktop icon hover, sticky-note buttons, the
overview's mini windows, the installer's showcase dots, an active Quick Settings tile) use
`--os-on-color`. An earlier codemod had turned `rgba(255,255,255,a)` into the text colour, which
is near-black in light mode. Panel and overlay surfaces use `--os-surface-overlay`.

Not yet moved onto the kit classes themselves: apps still use their own class names
(`.settings-btn`, `.media-card`, …) over the kit tokens. Renaming them to `.os-button` etc. is
cosmetic now that the values come from one place; do it as each app is touched.

## Responsive: every app down to a phone

An OS design goal is that every app works on every surface. The case that sets the bar is a phone
opening a full remote desktop session (not shadow mode): each app window is then phone-sized and must
become a proper mobile layout. Apps don't write their own breakpoints for this. The app shell and the
kit do it once.

**The window's size class.** `AdaptiveLayout.js` (in `app-shell/`, created by `OsAppShellBase`)
watches the window's root with a ResizeObserver and sets `.oas-root[data-os-size]`:

| Size | Width | What changes |
|---|---|---|
| `phone` | under 600 px | the patterns below |
| `tablet` | 600 to 899 px | the sidebar narrows to `min(200px, 30vw)` |
| `desktop` | 900 px and up | nothing |

It measures the window, not the screen, so a window resized on the desktop and a phone-sized
remote session behave the same. Mini windows (`data-window-mode="mini"`) keep their own compact
layout and are left alone. Each app runs in its own document, so an app's own
`@media (max-width: …)` rules keep working as well.

The kit keys on this attribute rather than CSS container queries. The drawer and panes need
JavaScript state anyway, and making the workspace a size container (`container-type`) adds layout
containment. That would make the workspace the containing block and stacking context of every
app's `position: fixed` overlay (modals, toasts), and would clip them.

**The patterns** (framework-base.css, `@layer base`). On a phone they are `!important`, because
they must win over each app's own unlayered layout:

| Pattern | How an app opts in | On a phone |
|---|---|---|
| Sidebar → drawer | use `.os-sidebar`, or put `data-os-adaptive="sidebar"` on the side column | The sidebar leaves the layout and its column collapses. A button in the title bar slides it in from the start edge over a scrim. Choosing an item (`.os-sidebar-item`, a link, or the column's own `data-os-open-items` selector), tapping the scrim, or pressing Esc closes it. |
| List / detail panes | `data-os-adaptive="list"` and `"detail"` (and `data-os-open-items="<selector>"` for the list's items) | One pane at a time, the list first. Opening an item shows the detail and a back button in the title bar. A button inside an item (star, delete) doesn't open it. Apps can also call `this.adaptive.showDetail()` and `showList()`. |
| Aside / splitter | `data-os-adaptive="aside"` (previews, inspectors), `"splitter"` (resize handles) | Hidden. |
| Rail → bottom bar | `data-os-adaptive="rail"` | An icon rail becomes a tab bar along the bottom (iOS and Android). |
| Toolbar overflow | `.os-toolbar`, with `data-os-adaptive="secondary"` on less-used controls | One scrolling row: icon buttons drop their labels, and secondary controls go behind a "More" button whose menu lists them and clicks the original. |
| Phone-only hiding | `data-os-adaptive="desktop-only"` | Hidden. |
| Touch targets | automatic | 44 px rows, buttons, fields and tabs (Apple's guideline; Material uses 48 dp), 16 px field text, a 40 px title bar. |
| Stacking | `.os-adaptive-stack` (flex) / `.os-adaptive-grid` (grid) | One column. |
| Fit | automatic | Dialogs, cards, images, tables and frames never get wider than the window. |

These follow the adaptive patterns used elsewhere. libadwaita's `AdwNavigationSplitView` and
`AdwOverlaySplitView` collapse a split view into navigation or an overlay sidebar at a breakpoint.
iOS and Android use list/detail navigation with a back button, bottom tab bars and overflow menus.

**Rules for app authors.**
- Mark structure with the roles above. Don't add your own phone breakpoints for these patterns.
- Never fix a width wider than 390 px without capping it with `min(…, calc(100vw - 16px))`. This
  includes inline styles set from script.
- Give icon-only buttons an `aria-label` or `title`; the overflow menu uses it as the label.

**Checks.**
- **`system-ui-server/tests/adaptive-layout.test.js`** lays out a typical app in headless
  Chrome at 390×844, 768×1024 and 1280×800. It uses the shipped framework-base.css, the shell's
  styles and AdaptiveLayout.js, and drives the drawer, the panes and the overflow menu. It checks:
  - nothing reaches past the window's edge;
  - targets are at least 44 px;
  - the drawer, the panes and the overflow menu behave as described above.

  The test is skipped when no headless Chrome or Chromium is installed.
- **`system-ui-server/tests/responsive-apps.test.js`** checks that:
  - every app window is an app-shell window and none turns the adaptive layout off;
  - every side column (`…-sidebar`, `…-rail`) is marked;
  - no app style fixes a width wider than a phone without capping it.
- **`tests/ui/eval/responsive-check.js`** is a live check in the real WebKit. Run
  `os-cfg ui eval tests/ui/eval/responsive-check.js --surface <app surface> --uid <uid>`. It
  resizes the app window itself to 390 and 768 px for a moment and then puts it back at its own
  size, so the app's viewport `@media` rules apply as they would on a phone. It reports overflow
  (the outermost element that reaches past the edge; the shell's resize handles are ignored), the
  size class, the drawer, back button and panes, and controls smaller than 32 px. A maximized
  window, or a page with no window bridge, is measured by narrowing the shell's root instead;
  `mode` says which (`window` or `root`). In `root` mode viewport `@media` rules do not apply, so
  key app rules on the size class (`.oas-root[data-os-size="phone"]`) or a container query.
- **Per-app layout tests** use the same headless Chrome method on an app's own markup:
  `calculator/tests/calculator-responsive.test.js` (every mode at its sizes, the tape drawer) and
  `media/tests/media-playback-bar-responsive.test.js` (the playback bar at phone, tablet and
  desktop widths).

**Resizing a window from an app.** `OsAppShellBase.requestWindowSize(width, height)`
asks the shell to resize the app's own window (never a maximized one); the one path for in-shell
and native windows is `app-shell/WindowSize.js`, which mini mode uses too. An app that changes
mode can follow it with its window, as Calculator does, but should stop once the person has sized
the window themselves.

## Keeping it this way

- **`system-ui-server/tests/ui-kit.test.js`** checks that:
  - the kit is in `@layer base` after the declared layer order;
  - every themable kit value is a token, and every token has a default;
  - the migrated sidebars use the kit classes;
  - no app rule for a sidebar or nav item, or for a heading, sets its own font, size or weight;
  - only the lock screen, greeter and avatar put the display font on a root;
  - no shared stylesheet has a universal margin/padding reset outside `@layer reset`.
- **`system-ui-server/tests/ui-kit-pieces.test.js`** checks that:
  - every app's button, field, card and tab base rule uses the kit token wherever the kit has one
    (it lists each own value it finds);
  - Bootstrap buttons, inputs and selects take the kit's size, height and corners;
  - white highlights over wallpaper and notes use `--os-on-color`, not the text colour.
- **`files/tests/files-columns-fit.test.js`** checks that the Files sidebar never scrolls sideways.
- The responsive checks are listed under [Responsive](#responsive-every-app-down-to-a-phone).
