---
schemaVersion: 1
id: architecture/specs/sign-in-screen-scale
title: Sign-in screen display scale
description: The sign-in screen uses the display scale last kept in Settings for each screen, and falls back to its normal size whenever that is not possible.
guide: architecture
version: 0.3.0
created: 2026-12-17
updated: 2026-12-17
last_updated: 2026-12-18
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
4. A scale that leaves less than 800 × 664 logical pixels does not fit. The screen then uses the largest offered
   step below it that does, and 100 % when none does. *Addition, 2026-12-17:* someone who needs 200 % must
   not get the smallest text at sign-in. 664 is the measured height of the sign-in page with an error line and the recovery-key link showing
   (`OsLoginShell.js`, 2026-12-17). Below it, the network and power buttons leave the screen. So a 1920 × 1080
   screen kept at 175 % (1097 × 617) or 200 % signs in at 150 % (1280 × 720). The file keeps what the person chose.
   Making the page need less height, so that larger steps fit, is planned after 0.3. Settings itself has no minimum: the desktop
   still gets the scale the person kept.
5. Only the scale is taken over. Resolution, rotation and arrangement stay the compositor's own choice.
6. The lock screen needs nothing: it is a layer-shell window in the person's own compositor, at their scale.
7. Nothing here can stop the sign-in screen. A missing or broken file, an unreadable screen, or a helper that
   fails or takes longer than four seconds all give the normal size.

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
save, and the real end of `start-login-shell` with a stand-in compositor. The session agent has its own input
test. `system-ui-server/tests/sign-in-scale.test.js` covers what is sent, and
`settings/tests/settings-save-on-change.test.js` that only Keep sends it.

Live check: keep 150 %, restart, and look at the sign-in screen.
