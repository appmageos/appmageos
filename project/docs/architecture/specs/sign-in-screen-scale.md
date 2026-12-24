---
schemaVersion: 1
id: architecture/specs/sign-in-screen-scale
title: Sign-in screen display scale
description: The sign-in screen uses the display scale last kept in Settings for each screen, and falls back to its normal size whenever that is not possible.
guide: architecture
version: 0.3.0
created: 2026-12-17
updated: 2026-12-22
last_updated: 2026-12-22
tags: []
links: []
maturity: preview
---
# Sign-in screen display scale

## The requirement

Everything follows the display scale: screenshots, previews, the dock preview and the workspace switcher
all honour the scale the person set.

When a person keeps a scale in Settings, the computer remembers it for that screen, and the sign-in screen
uses it too. It saves only which screen it is and the scale, nothing personal. On a shared computer, the
last person's choice applies to everyone's sign-in screen.

Everything below that is not in that requirement is an **addition**: how a screen is recognised, the
minimum size, the largest step that fits, the limits, who may save, and the fallbacks.

## Behaviour

1. **Keep** in Settings › Display remembers the scale of every screen that is on. Revert, or letting the
   countdown run out, remembers nothing.
   The Keep button is human-only (`data-human-only`): only the person can see whether the new scale is usable.
2. The next time the sign-in screen starts (a restart or a sign-out), each known screen uses its remembered
   scale. The last choice wins, whoever made it.
3. A screen nobody kept a scale for uses its recommended scale (below), 100 % when unsure.
4. A scale that leaves less than 800 × 505 logical pixels does not fit. The screen then uses the largest offered
   step below it that does, and 100 % when none does. *Addition, 2026-12-17:* someone who needs 200 % must
   not get the smallest text at sign-in. 505 is the measured height of the sign-in page (below, "The page's
   height"). So a 1920 × 1080 screen signs in at every step up to 200 % (960 × 540); a 1366 × 768 screen kept at
   175 % or 200 % signs in at 150 % (911 × 512), and 1280 × 720 at 125 %. The file keeps what the person chose.
   Settings itself has no minimum: the desktop still gets the scale the person kept.
5. Only the scale is taken over. Resolution, rotation and arrangement stay the compositor's own choice.
6. The lock screen needs nothing: it is a layer-shell window in the person's own compositor, at their scale.
7. Nothing here can stop the sign-in screen. A missing or broken file, an unreadable screen, or a helper that
   fails or takes longer than four seconds all give the normal size.

## The page's height

The requirement: at 1920 × 1080 and 200 % (960 × 540 logical pixels) the password field, Sign In, the error
line, the recovery-key link, network and power are all visible or reachable, and the normal layout at 100 % is
unchanged (TASK-925).

How (all of it an **addition**):

1. **The screen never scrolls.** The page is exactly one screen high. The top bar (theme, language, clock) and
   the bottom bar (network, power) keep their own rows, and only the middle, with the card, scrolls when the
   card is taller than the room left. Auto margins centre the card, so its top is never cut off when it
   scrolls. Before this, a tall card pushed the bottom bar off the screen.
2. **Below 720 logical pixels the layout gets tighter**: bars 60 px instead of 80, a smaller clock, avatar
   60 px instead of 92, a smaller name, less padding and space in the card, and the password field and Sign In
   44 px instead of 48 (still the touch-target size). The user and language lists get shorter so they stay on
   the screen. From 720 up, the page is exactly as before.
3. **Measured, not estimated.** `subsystems/web-runtime/apps/desktop-shell/tests/browser/sign-in-height/run.sh`
   renders the page in WebKit from `OsLoginShell.js` itself, with the longest error line ("Your password was
   accepted, but the desktop could not start. …") and the recovery-key link showing, in all five languages. It
   checks 960 × 540, 1097 × 617, 1093 × 614, 800 × 540 and 1920 × 1080, finds the smallest height at 800 px
   wide where everything is visible without scrolling, and fails when `MIN_LOGICAL_HEIGHT` is below the largest
   of them. Measured 2026-12-22: English, Hindi and Arabic 469, Spanish 487, Tamil 505; before, 650 to 686.
   The 100 % positions are identical before and after.

## Recommended scale for a new screen

The requirement: people see a properly sized screen instead of a tiny one, and the choice works sensibly
across different screens.

Everything in this section beyond that requirement is an **addition**, with one bound: the worst case is
100 %, never worse.

1. A screen nobody chose a scale for starts at its **recommended** scale, on the sign-in screen and on the desktop.
2. The rule (`appmage_sign_in_scale.py`, `recommended`): pixels per inch from the screen's EDID size and its
   preferred mode, divided by 105, rounded down unless within 0.08 of the next step, at most 200 %, and it must leave
   the desktop 1280 x 720. 15.6" 1080p 125 %, 14" 1080p 150 %, 13.3" 2560x1600 200 %, 24" 1080p and 27" 1440p 100 %,
   27" 4K 150 %.
3. **100 % when unsure:** no EDID or no size (projectors, many TVs), a size under 20 cm across (some monitors write
   the aspect ratio as the size), over 1 m across (a TV, watched from a distance), a shape that doesn't match the
   mode, or a VM's display.
4. **The person's choice wins.** The sign-in screen uses a kept scale over the recommendation. The desktop writes the
   recommendation once, as an `[output:<connector>]` section with only `scale` (`Display.js`,
   `applyRecommendedScales`, at session start, never awaited); a section that exists is the person's and is never
   changed again.
5. Checked on a 0.3.0 test laptop (15.6" 1920x1080): recommended 125 %, applied live by Wayfire.

## The file

`/var/lib/appmage/config/sign-in-scale.json`, owned by root, mode 0644, so the `greeter` account can read it:

```json
{"schemaVersion":1,"screens":[{"id":"edid-<32 hex digits>","scale":1.5}]}
```

- `id` is a hash of the maker, product and serial number in the screen's EDID, so a screen is recognised on
  another connector and the file holds no serial number. A screen without an EDID is `port-<connector>`.
  Two screens of one model without serial numbers count as the same screen.
- At most 16 screens; the one kept longest ago makes room.
- It belongs to the computer: it survives restarts and updates, and a reinstall that keeps the computer's
  data. An install on a disk starts without it. A portable drive made from the live session keeps the live
  session's file, which applies only to the same screens. `appmage-dev-reset-to-live` removes it.

## Who may change it

| Step | Check |
|---|---|
| `OSConfigurationRpc.rememberSignInScale` | takes no input; reads the screens from the compositor; `agent: false` |
| session agent, `sign-in-scale-set` | 1 to 8 entries of connector name and offered step; nothing else |
| Root1 `SignInScaleSet(s)` | polkit `org.appmage.display.sign-in-scale`, granted only to the session agent |
| Root1, logind | the account has an active, local, graphical session on a seat; unknown counts as no |
| Root1, input | the same checks again, at most 2048 characters; the screen's identity is read from the kernel, never taken from the caller |

There is no password, because it only changes how big the sign-in screen looks. A remote session with its own
desktop has no real connector and no seat, so it changes nothing. If Root1 refuses, the kept display change
stands and the reason goes to the log.

## Starting the sign-in screen

`start-login-shell` runs `appmage_sign_in_scale.py --greeter-config` as `greeter`. When a scale applies, it
writes a copy of `/etc/greetd/wayfire-login.ini` with `[output:<connector>]` and `scale` into the greeter's
runtime folder and prints its path. Otherwise it prints nothing and the normal file is used. It never writes
`mode`: `mode = auto` made the compositor spin. If screens are remembered but none is connected yet,
it waits up to 1.5 seconds for the graphics driver.

## Tests

`tests/root1/test_sign_in_scale.py` covers the file, broken files, unknown screens, the minimum size, who may
save, and the real end of `start-login-shell` with a stand-in compositor. `desktop-shell/tests/sign-in-height.test.js`
checks the layout rules of "The page's height" without a browser, and `tests/browser/sign-in-height/run.sh`
measures the page (Docker, Playwright's WebKit image). The session agent has its own input
test. `system-ui-server/tests/sign-in-scale.test.js` covers what is sent, and
`settings/tests/settings-save-on-change.test.js` that only Keep sends it.

Live check: keep 150 %, restart, and look at the sign-in screen. For the page's height: keep 200 % on a
1920 × 1080 screen, restart, type a wrong password, and see the error line, the recovery-key link (an
administrator on an encrypted computer), network and power.
