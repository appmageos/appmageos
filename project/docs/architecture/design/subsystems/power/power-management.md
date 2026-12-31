---
title: Power Management
description: "Settings > Power: power mode, idle timers, automatic suspend, lid and power button, Allow suspend and keep-awake during remote sessions; who owns idle state and where each decision is made."
guide: architecture
version: 0.3.0
last_updated: 2026-12-24
maturity: preview
---

# Power Management

Decisions (2026-12-16): suspend is the person's choice; there is no network wake (a
sleeping machine cannot be reached from the portal, and a headless VM cannot be woken at all);
keep-awake during a remote session is on by default; "Allow suspend" is off by default on
virtual machines and computers with no display.

## Pieces

| Piece | Where | Role |
| --- | --- | --- |
| `power` settings group | `system-ui-server/src/server/defaults/power.json`, `helpers/os-config/settings-schema.json` | The person's choices. Per user, never synced (`sync: false`). `allowSuspend` is absent by default (= automatic). |
| Policy | `src/server/desktop/PowerPolicy.js` | Plain functions: defaults, Allow suspend detection, swayidle config, `wayfire.ini` keys, lid/button takeover, low battery. |
| `PowerService` | `src/server/services/PowerService.js` (eager) | Reads the machine (UPower, logind, systemd, power-profiles-daemon) and applies the policy on start, on every `power` save, on AC/battery change and when remote sessions change (10 s poll). |
| `PowerRpc` | `src/server/rpc/PowerRpc.js` | `getState`, `setPowerMode`, `suspend`. |
| `os-cfg power` / `os power` | `src/server/ai/commands/cli/power.js` | One `CliGroup` definition: `status`, `mode`, `set`, `suspend`. |
| Settings panel | `apps/settings/src/client/components/panels/PowerPanel.js` | Immediate panel; each change is one `OSConfigurationRpc.setSetting`. |
| Suspend gate | `DesktopSessionService.requestAction("suspend")` → `PowerService.suspendGate` | Every Suspend (menus, power button, lid, Assistant, os-cfg) passes it. |

## One owner for idle state

The compositor owns idle state. Wayfire tracks seat activity and idle inhibitors
(`idle-inhibit-unstable-v1` from apps, plus its `idle` plugin while a window is fullscreen) and
publishes it as `ext-idle-notify-v1` (wlroots notifier, `wlr_idle_notifier_v1_set_inhibited`).
Two consumers act on that one state, both written from the `power` group by `PowerService`:

- **Screen off**: Wayfire's own `idle` plugin, `[idle] dpms_timeout` in the user's
  `wayfire.ini` (`screensaver_timeout = -1`, `disable_on_fullscreen = true`). Wayfire reloads the
  file and loads the plugin when it changes.
- **Dim, lock, idle suspend, logind IdleHint**: `swayidle -w -C $XDG_RUNTIME_DIR/appmage/idle.conf`
  in a transient user unit `appmage-idle`. Dimming starts 30 s before the screen turns off
  (40% of the current brightness, restored on activity); locking 5 s after it turns off; `idlehint` mirrors the first idle stage into logind. The idle
  suspend is never a bare `systemctl suspend`: it posts `idle_suspend` to the session's shortcut
  endpoint and `PowerService.idleSuspend` decides (Allow suspend, a remote session, any other
  logind `sleep`/`idle` block inhibitor). On a power-source change the config is rewritten and
  swayidle restarted (timers start again).

**A remote viewer wakes the screens.** A screen that is off has no picture, so a capture of it fails. Before
`appmage-streamd` starts the capture of a desktop it looks for a lit monitor, and when there is none it asks the
compositor (`appmage/wake-screens` of our Wayfire plugin) to act as if somebody had moved the mouse, then waits up to
4 s for the first one. The lock stays, and the screens sleep again after the usual time. The plugin gives the sign
twice: Wayfire's `idle` plugin only lights the screens at the first one and starts its timer at the next.
`just test-monitor-plugin` checks it.

**Locked before they wake.** Waking counts as input, so the timer that locks after the screens turn off starts again.
A viewer who stays connected would put the lock off for ever. So when "Lock when the screen turns off" is on, the
stream starts `os-shell-lock.service` first and wakes the screens only once the lock holds. If it can't lock, the
screens stay off.

**Locked before sleep.** The screen locks before every sleep, whoever asked for it: a menu, the lid,
the power button, the idle timer, logind or a command. It does not depend on the screen-off time or
on Allow suspend. Only the person's own `lockAfterScreenOff: false` ("Lock when the screen turns
off", which also covers suspend and stays available when the screen never turns off) turns it off.
A closed lid that does not suspend follows the person's lid choice: Lock locks, Do nothing does not.
What does it is a swayidle of its own (user unit `appmage-sleep-lock`, `before-sleep` and nothing else). It runs from
login on and is never restarted for a change: not for another power source, other timers or a new start of the session
server, because a sleep in such a moment would find nobody who locks. Nothing else may go into its config.
It holds logind's sleep delay while it starts `os-shell-lock.service`, which is ready only once
the compositor holds the lock. logind waits at most `InhibitDelayMaxSec` (15 s here, `logind.conf.d/50-appmage-lock-before-sleep.conf`; the start limit of the lock screen). After that
the computer sleeps anyway, because a closed laptop that stays awake can overheat; the lock that is
still starting then takes hold on waking.

While the screen is recorded, `appmage-streamd` holds an idle inhibitor of the compositor, so both consumers wait
(`screen_on.rs`; Screenshot's design guide). Keep-awake for a remote session is different: it holds only logind
`sleep:idle`, so the computer stays awake and the screen may still turn off. Work of the session itself, such as a
recording of sound only, holds off the idle suspend with `PowerService.holdOffIdleSuspend`.

swayidle is in `mkosi.conf` (Arch `extra`, pinned snapshot). Without it the screen still turns off;
`getState().idle.available` reports false and the service logs it once.

## Why the user manager

The session server is a *system* unit (`user-session-server@<uid>.service`) with no logind
session, so polkit treats it as "any" and refuses `inhibit-block-*`, `inhibit-handle-*` and
power-profiles-daemon's `switch-profile` (verified on the test laptop, 2026-12-16: "Access denied").
The person's systemd user manager is in the `manager`-class session, which is active. So:

- inhibitors run as transient user units holding `systemd-inhibit … sleep infinity`
  (`appmage-power-keep-awake`, `appmage-power-buttons`); held = unit running; stopped on
  release, at logout, or on the next start's reconcile;
- a lock never asks for a password. A person who is only on a remote desktop of their own, or in a
  container, has no session at a seat, and logind's policy then wants an administrator's password to
  block sleep. `systemd-inhibit` is therefore always called with `--no-ask-password`. The unit is of type
  `notify` and starts only once the lock is held, so a refused lock is known at once: it is logged, the
  remote session goes on, `getState().remote.keepAwake` says false, and logind keeps the lid and the
  power button. It is tried again at every change and every three minutes, because the person may have signed
  in at the computer since. Without the lock, closing the lid or a suspend from elsewhere ends the remote
  session; our own idle suspend still waits, because it counts remote sessions itself;
- the power mode is set with `powerprofilesctl set` in a transient user unit and read back over
  D-Bus. The old `cpupower` path in `SystemRpc.setSystemControl` is gone.

Reads (UPower `LidIsPresent`/`LidIsClosed`/`OnBattery` with change signals, logind `Handle*`,
`Docked`, `ListInhibitors`, systemd `ListUnitsByPatterns`, power-profiles-daemon `Profiles`,
`ActiveProfile`, `PerformanceDegraded`) are plain D-Bus from the session server.

Note: `SessionEndService`'s shutdown delay inhibitor (`ShutdownInhibitor`) is spawned from the
session server directly and is refused for the same reason. That is a separate follow-up.

## Lid and power button: no root, no logind config rewrite

logind keeps handling the lid and the power button whenever it already does what the person
chose (out of the box: lid → suspend, power key → poweroff). The session takes them over the
GNOME way, with `handle-lid-switch` / `handle-power-key` block inhibitors, only when:

- the choice differs from logind's own `HandleLidSwitch` / `HandleLidSwitchExternalPower` /
  `HandlePowerKey` (Ask can only be done by the session), or
- a remote session is keeping the computer awake (closing the lid or pressing the button then
  warns first instead of cutting the remote session off).

While taken over, the lid arrives as UPower's `LidIsClosed` change (ignored when logind reports
`Docked`) and the power key through a compositor binding (`[command] binding_power_button =
KEY_POWER`, which posts `power_button` to the shortcut endpoint; it does nothing while logind
handles the key). No privileged change is needed, so there is no Root1 method; the inhibitors end
with the session. At the login screen logind's own handling applies.

When Allow suspend is off, a lid choice of Suspend becomes Lock and a button choice of Suspend
becomes Ask.

## Allow suspend

`suspendDefault`: off when `systemd-detect-virt` names a hypervisor or no DRM connector reports
`connected`; on otherwise. The person's explicit `allowSuspend` wins; "Use the default" removes the
key. When not allowed: `getSessionState().canSuspend` and `getSystemControls().canSuspend` are
false (Quick Settings hides Suspend), `DesktopSessionService` refuses with `SUSPEND_NOT_ALLOWED`
(both at the gate and in `performAction`), and the swayidle config has no idle suspend. It still locks before a sleep that something else starts.

## One answer for "can Suspend be offered"

`DesktopSessionService.suspendAvailability()` is the only source: logind supports it for the
caller's role (`OSPrivilegedActionService.capabilities()`; `"inhibited"` still counts, since logind
ignores the caller's own inhibitors when the action is requested), and the Allow suspend policy
allows it. `getSessionState().canSuspend` and `SystemRpc.getSystemControls().canSuspend` both read
it (false when it cannot be read). Quick Settings' power page follows every
`system-controls-changed` refresh and redraws itself while open; the login screen shows Suspend only
when `getSessionState().canSuspend` is true. (Bug 2026-12-16: the page drew from the controls read
when Quick Settings was drawn, and logind's `"inhibited"` from our own keep-awake was taken as "no".)

**Login screen**: `os:greeter` may request `os.power.suspend`. Before login no
person's Allow suspend applies; the machine default decides (off on a VM or with no display). The
login screen never suspends while a remote session is connected or a signed-in user holds a
`sleep` block inhibitor (`PowerService.loginScreenHold`), and it shows no "Suspend anyway" there.
logind itself is reached through the shipped `10-power.rules` polkit rule (suspend allowed for local
users); `suspend-ignore-inhibit` is not granted, so logind would refuse the same case. No Root1.

## Remote sessions

A connected remote session is an active `appmage-remote-media@<id>.service` (started by Root1 for
both portal and session-initiated sessions). While one exists and `keepAwakeRemote` is on, the
session holds `systemd-inhibit --what=sleep:idle --mode=block --who=AppMageOS` (visible in
`systemd-inhibit --list`), released when the last one ends or the setting is turned off.
logind ignores inhibitors held by the caller's own uid, so a manual Suspend by the person still
works after the warning.

Choosing Suspend while one is connected opens a `SessionEndService` request with
`action: "suspend", reason: "remote"`; the desktop's `SessionEndPrompt` shows "Suspend?" with
Cancel / Suspend anyway (`humanOnly`: the Assistant cannot answer it). The RPC returns
`REMOTE_SESSION_CONNECTED` with the request id.

## Low battery

Every poll: at 20% while discharging, switch to Power saver once (remembering the previous mode,
restored when plugged in); a notification at 10% and a critical one at 5%.

## Open

- The portal's view of a sleeping computer needs the portal side (MageLink)
  to show "asleep/unreachable" from the agent's last-seen time; not in this change.
- The power button's Ask opens nothing while the screen is locked.
- Wake-on-LAN is deliberately absent (a product decision).

## While the screen is locked

The compositor holds the lock (see [Lock Screen App](../web-runtime/apps/lock-screen-app.md)): it shows only the
lock screen and gives it all input. `SessionLock.js` in the session server follows the lock by D-Bus events, nothing
is polled, and keeps the session quiet behind it:

- `DesktopWindowService.openTransientSurface` refuses every panel and dialog with `SESSION_LOCKED`. Permission and
  pairing questions count as not allowed. Dialogs already queued open after unlocking.
- The Assistant doesn't listen: see
  [Wake-word activation and voice focus](../../../specs/wakeword-activation-and-voice-focus.md), section 18.
- Locking closes an open panel. An open dialog stays under the lock screen, so an unfinished answer isn't lost.
- `DesktopShortcutService` acts only on sound, media, power button, idle suspend, lock and screen reader keys. A new
  shortcut is refused unless it is added to `WHILE_LOCKED`.
- The compositor runs none of its own key bindings while locked. The session server holds the allowed keys itself for
  that time (`lockedKeys` in `SessionLock.js`, held through `CompositorKeys.js`), read from the person's
  `wayfire.ini`. They end with the lock, or with the server.
- `systemctl --user start os-shell-lock.service` returns once the screen is locked, so a suspend that waits for it
  never sleeps with the desktop visible.
