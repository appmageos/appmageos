---
schemaVersion: 1
id: architecture/design/ui/ui-token-consistency
title: UI Token Consistency
description: Audit and fixes so Settings → Appearance (theme, accent, fonts, font size, dark/light, contrast, reduced motion) reach every desktop surface and built-in app through design tokens; where each option reaches; the tests that keep it that way.
guide: architecture
version: 0.1.0
created: 2026-12-05T18:27:19.623Z
updated: 2026-12-06T00:00:00.000Z
tags: [ui, theming, tokens, typography, accessibility, motion]
links: []
last_updated: 2026-12-23
maturity: planned
---
# UI Token Consistency

Every font family, font size, colour, corner radius, shadow and motion value on a surface must
come from a design token. The active theme sets the tokens; Settings → Appearance (font, font
size, accent, light/dark, contrast, reduced motion) changes them. A style that writes
`font-size: 13px`, `color: #334155`, `border-radius: 8px`, `box-shadow: 0 4px 16px rgba(0,0,0,.3)`
or `transition: .2s ease` is a place no setting and no theme can reach. Audit and fixes of
2026-12-05/06.

## How settings reach a surface

- `AppearanceManager` (`system-ui-server/src/client/core/`) runs in every page that loads the
  client bundle: the desktop shell surfaces and overlays, every in-shell app window, and the
  separate-process windows (installer, native-launch apps). It sets `data-bs-theme`,
  `data-contrast`, `data-reduced-motion` and the tokens inline on `<html>`, and follows changes
  live: socket `SETTINGS_CHANGED`, and `storage` events across WebKit processes. It then fires
  `appearanceChanged` on `window`.
- Fonts and sizes are resolved in one place, `appearance/AppearanceTokens.js`
  (`resolveTypography`, `typeScale`). The type scale `--os-text-2xs … --os-text-3xl` is set in px
  from the UI font size. `--app-font-content(-size)` is for content (messages, documents,
  editors); `--app-font-terminal` for code. Bootstrap's `--bs-font-sans-serif`/`-monospace`
  follow the settings too.
- The accent sets `--os-accent` and everything derived from it: focus border and ring, hover,
  selection, `--os-accent-strong` (gradients) and `--os-on-accent`.
- A separate document (an email body in a `srcdoc` iframe) gets the page's tokens through
  `followFrameTokens(iframe)`: written into the frame on load and again on every
  `appearanceChanged`, so an open message follows a change.
- A canvas cannot read CSS. Charts resolve their colours with `tokenColor(expression, element)`
  (a token or `color-mix` resolved where the chart sits) on each draw.

## Where each Appearance option reaches

| Option | Token(s) | Desktop, panels, overlays | In-shell apps | Separate-process windows | Iframes / canvas |
|---|---|---|---|---|---|
| UI font, content font, monospace font | `--app-font-ui/content/terminal`, `--bs-font-*` | yes | yes (0 literal families left) | yes | Mail body: yes (`followFrameTokens`). Terminal: reads the tokens on change. |
| Font size (text scale) | `--os-text-*`, `--app-font-*-size` | yes | yes (0 px font sizes left) | yes | Mail body: yes |
| Accent | `--os-accent`, `-strong`, focus/hover/active | yes | yes, except identity colours (below) | yes | charts: yes (`tokenColor`) |
| Light / dark | surfaces, text, borders, shadows | yes | yes, except ~950 colour literals still per-component (below) | yes | Mail body: yes; charts: yes |
| Contrast | `[data-contrast="high"]`: borders, secondary/muted text at full strength, 3px focus ring, no blur/texture | yes | through the tokens: as far as each style uses them | yes | Mail body: yes |
| Reduced motion | `--os-motion-duration-*` → 0, and the global `[data-reduced-motion]` rule | yes | yes | yes | — |

Surfaces where an option still does not fully reach:
- **Colour literals left per component** (820, down from 2706): mostly fixed decorative
  palettes (Assistant voice card, desktop sticky-note tints, Settings background swatches,
  App Center category art, installer showcase), the boot progress overlay
  (`UIProgressManager`, runs before settings load) and the avatar catalogue (identity). Light
  mode and high contrast do not restyle these.
- **Drop shadows written out** (204). Plain ones use `--os-shadow-xs…xl`.
- **Loops longer than 600 ms** (spinners, pulses) keep their duration, so reduced motion does not
  turn them into a 0 ms flicker; the global reduced-motion rule still stops them.
- **Canvas content** that is the person's own (Draw, Photos editor, PDF pages) keeps its
  colours by design.

## What changed (first-party client styles)

| Kind | Before | After | Fix |
|---|---:|---:|---|
| px font sizes | 1636 | 0 | Type scale (11→2xs, 12→xs, 13→sm, 14→base, 16→md, 18→lg; others `calc(var(--os-text-base) * n)`). |
| Literal font families | 101 (incl. `monospace`) | 1 | `var(--app-font-ui)` / `var(--app-font-terminal)`, no literal fallbacks. The one left is the print document (paper). Chat and Assistant messages use the content font. |
| px corner radii | 1115 | 41 | `--os-radius-xs…xl`, `pill` by size. Left: hairlines (≤3px) and multi-value corners. |
| Literal colours | 2706 | 947 | See Colours. |
| Written-out shadows | — | 362 | Plain drop shadows → `--os-shadow-*` by blur; shadow colours → `--os-shadow-color`. |
| Literal durations / easings | — | 62 | `--os-motion-duration-fast/base/slow` (≤160/≤280/≤600 ms) and `--os-motion-easing-standard`. |

### Colours

New tokens (`themes.css`), so an app never needs a literal: `--os-danger`, `--os-success`,
`--os-warning`, `--os-info` (from the theme's Bootstrap colours), `--os-on-color` (text on an
accent, status or dark fill), `--os-on-accent`, `--os-shadow-color`, `--os-scrim-color` (dimming,
letterbox), `--os-accent-strong`, `--os-focus-outline-width/-offset`.

Mapping (meaning-preserving):
- Light-mode slate text greys → `--os-text-primary/secondary/muted`.
- Accent-family blues/indigos/violets → `var(--os-accent)` (with alpha via `color-mix`).
- Status reds/greens/ambers/sky → the status tokens.
- White text or a solid white fill → `--os-on-color`; translucent white tints (hover, borders on
  dark glass) → `--os-text-primary` mixed, so they invert in light mode.
- Black → `--os-shadow-color` in shadows, `--os-scrim-color` elsewhere.
- The light-mode component block in `themes.css` and the light launcher/notification panels:
  `--os-surface-1/2/3` and the text tokens.

Kept on purpose (identity or data, not chrome): avatar palettes; terminal palette; file-type
icon colours (Files); document-type colours (Office); chart and partition segments (Settings →
Disks, Storage); chat source icons (WhatsApp green etc.); the Phone outgoing-call icon;
colours a person chose (calendars, contacts, notes, Draw, Photos); the print document.

## Other consistency fixes

- Keyboard focus: one ring for every control reached by keyboard (`framework-base.css`), from
  `--os-focus-border` (the accent) and `--os-focus-outline-width/-offset` (thicker in high
  contrast). Many components set `outline: none` with no replacement.
- Motion: durations now come from the theme's motion tokens, which reduced motion sets to 0.
- Mail: message bodies use the content font and size and the surface/text tokens, live.
- Text Editor: code in the monospace font at the content size; rich text in the content font.
- System Monitor and shared telemetry charts: colours from `--os-metric-*`, `--os-accent`,
  `--os-info` and the text tokens, resolved per draw.
- Dock tooltip in light mode: the overlay surface instead of a fixed dark box.

## Keeping it this way

- The [UI Kit](ui-kit.md) gives each kind of element (sidebar, list row, toolbar, tabs, buttons, fields, cards, page titles) one tokenized look shared by all apps; `system-ui-server/tests/ui-kit.test.js` keeps app sidebars on it.
- `node scripts/check-ui-tokens.mjs` runs in `just sync`, `just check-agent-docs` and the image build, and
  `system-ui-server/tests/ui-token-consistency.test.js` tests it. The scanner is
  `tests/helpers/ui-token-scan.js`; its rules, in `UiKitLint.js`, are the ones that creations must pass too.
  A new place fails at once: with a test alone, over a hundred files and rules had passed their limits in two weeks.
- `tests/fixtures/ui-token-baseline.json`: how many old places a file may still have. Limits only go
  down; after a clean-up, `node scripts/check-ui-tokens.mjs --lower` takes them down. Never raise one.
- `tests/fixtures/ui-fixed-styles.json`: the exact values that are right as they are, each file with
  its reason: a document or picture of the person, a printed page, a QR code, a page that also runs
  without a theme. Any other value in such a file still counts.
- No finding: a fallback (`var(--os-radius-md, 8px)`), a definition on its own line
  (`--tl-video: rgba(…)`, for an app's own palette), a ring, inset line or glow without offset in a
  theme colour, a corner up to 3 px, a loop longer than 600 ms.
- `system-ui-server/tests/appearance-reaches-base-styles.test.js` runs the real
  `AppearanceManager` and resolves the shared base styles' `var()` chains: a font-size change
  resizes `body` and the type scale; an accent change recolours the focus ring and selection
  tokens; font choices reach the UI/content/monospace tokens; high contrast brings secondary
  text to full strength and thickens the focus ring.

Out of scope for the scanner: vendor code, `themes.css` token definitions, generated palettes,
smoke tests.

## Not done yet

- The remaining literals above, which need a per-component design look rather than a codemod.
- `themes.css` preset-specific rules still hold px sizes and literal colours (the theme work owns
  them); the scanner skips the file.
- px spacing (padding/gaps): there is no spacing scale beyond `--os-space-xs`, `--os-btn-pad*`
  and `--os-ctrl*`.
- Visual review on a running desktop: larger UI font sizes in fixed-size boxes, light mode now
  that translucent white tints invert, and high contrast in each app. No sync was done for
  this work.
