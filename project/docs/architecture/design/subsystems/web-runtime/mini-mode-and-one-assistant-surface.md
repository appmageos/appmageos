---
title: Mini Mode and One Assistant Surface
description: How any app shrinks to a small always-on-top window and back (Media, other apps), how the Assistant lives in a panel orb and a pill beside the panel instead of a second UI, and the generic screen-edge glow.
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: planned
status: in-progress
---

# Mini mode and one Assistant surface

Requirement (2026-12-03): there must be one way to interact with the agent, not two. Voice commands and the
avatar had their own UI (the avatar's "Mascot Companion" card in the system overlay, on its own
`avatar-live` thread). They are replaced by **one** Assistant. Mini mode is an OS capability any app
can use (a call, a video), not an Assistant feature.

> **Decision, 2026-12-08: Assistant: overlay only; window mini mode retained for Media and other
> apps.** The Assistant's compact and voice surface is the **voice overlay** (§2): an orb and a
> compact voice panel in the desktop's system overlay, always above every window, opened and closed
> without creating a window. The Assistant window is only the full chat window; it has no mini
> mode, no mini button and no voice auto-mini. Its own voice conversation button still talks in the
> thread open in the window, inside the window (§2, "The Assistant window's own buttons"). Window mini mode (§1, §1a,
> `WindowModes`, `WindowModeControl`, `ResidentWindowControl`) stays a platform capability, used by
> Media's mini player and any other app that declares it. Why: a mini *window* cost a window
> creation or resize per voice call (slow, and visibly glitchy), sat in the window stack where
> fullscreen and focus rules fought it, and kept a second copy of the voice client in the chat
> window; the overlay is already mapped, already above everything, and costs one small DOM subtree.

## 1. Mini mode, the capability

**What it is.** The same window (same webview, same state, no reload) at a small size, always on
top, visible on every workspace, movable by dragging. One button returns it to its normal size,
position and stacking. Moves glide (ease-out, a few geometry steps); with Reduce Motion they jump.

**Opting in.** An app adds `mini` to its shell config (the options passed to `OsAppShellBase`):

```js
mini: { width: 360, height: 250, chrome: false } // chrome:false = the app draws its own mini UI
```

`OsAppShellBase` then shows a "Mini window" button (`bi-pip`) in the title bar; in mini mode the
title bar becomes a drag strip with "Expand" (or disappears with `chrome: false`). The app is told
through `onWindowModeChange(mode)` and the `app-shell:window-mode` event, and the shell root gets
`data-window-mode="mini"`. API: `this.setWindowMode("mini" | "normal")`, `this.windowMode`. The
client part is `WindowModeControl` (`system-ui-server/src/client/components/app-shell/`).

**How it works (verified live on the test laptop, 2026-12-03).**

| Step | Mechanism |
|---|---|
| Size | The window resizes itself: in-shell windows through the desktop handler's `configure_window`, native-process windows through `AppMageWindow.control("set-size")` (`supervisor.rs`). An app window's launch size is its default, not its minimum (`toplevel_min_size` in `desktop.rs`: at most 320×200), so it can become mini or a side panel. |
| Always on top, every workspace | `DesktopWindowRpc.setWindowMode` -> `WindowModes` -> Wayfire IPC `wm-actions/set-always-on-top` and `wm-actions/set-sticky`, on the view found by its title marker (`\| <windowInstanceId> -`, or the app id for native windows). |
| Place | Our plugin's IPC `appmage/set-view-geometry` (`wayfire-remote`): `corner` places at one of nine anchors inside the work area, `keep` resizes around an anchor, `query` reads geometry and the work area. Used only when `list-methods` reports it (a compositor loads a new plugin only at login). |
| Order | Going mini, the client calls the server **first** (it records the real size and place, then glides the window down), then sets its own size; going back, the client regains its size first, then the server glides it home. The client keeps the server's `normalSize` (the page's inner size is the window minus its frame). A page that reloads inside a mini window asks `DesktopWindowRpc.getWindowMode` and adopts it. |

**Where a mini window goes.** Nine anchors: top/middle/bottom × left/center/right, 24 px inside the
work area (`desktop/anchors.js`). Settings: Default Apps -> "Mini window position" (default
bottom-right), stored in `desktop-behavior.miniPosition`. AI -> Agent -> "Voice card position"
(`assistantPosition`, default **top-center**) is where the Assistant's voice overlay sits (§2), not a
window. Where the user drags a mini
window is remembered per app until they pick another place in Settings. Growing while mini keeps
the anchored edge: a top card grows down, a bottom card grows up.

Without the geometry method a mini window shrinks in place and the user can drag it.

A fullscreen app does not cover a mini window (verified on the test laptop, 2026-12-03, with Text Editor
fullscreen); the voice glow frames the fullscreen app too.

## 1a. One window model

Found 2026-12-06: opening the Assistant from the launcher or the panel applet did not
give a normal window, and restoring it came back at the mini size. Causes found: the server kept a
closed window's "mini" state (`WindowModes` never forgot it), so the next window adopted mini on
load; a window that opened straight into mini (wake word) recorded the mini card as its "normal"
size; and a launch while the voice card lingered left the card's way back armed, so a later
wake word could close a window the person had opened.

**Modes.** A window is `normal` or `mini`. The mode belongs to the open window; the server
(`WindowModes`) is the one record, and the page follows it.

**Remembered geometry, per mode.**

| Mode | Remembered | Never |
|---|---|---|
| normal | The window's last real normal size and place (taken when it goes mini). | A size at or near the mini size: a window that opened mini has no normal size yet and uses the app's launch size (`app.json` `launch.width/height`). |
| mini | Where the person last dragged it, per app, until another place is chosen in Settings (`lastMini`). | — |

**Entry rules.**

| How it opens or changes | Mode |
|---|---|
| Launcher, panel applet, hotkey, dock, desktop icon, Open With, `launchApp` without a voice intent | **normal**. An open mini window goes back to normal (its remembered size, else the launch size) and its voice-card way back is dropped. |
| A voice launch (`intent: voice`) of an app that declares mini | **mini**; when voice ends it goes back to how it was. (The Assistant: never a window; a voice launch opens the voice overlay, §2.) |
| Mini button / Expand | toggles. |
| Minimize / restore (dock, Alt+Tab) | keeps the mode it had. |
| The window closes | its mode is forgotten; the next window starts from the rules above. |
| A page reloads inside an open mini window | asks `getWindowMode`, which answers only for a window that is still open. |

## 1b. Resident windows and mode before first paint

**What the earlier mini mode was.** A resize after load. A wake word opened the window at the
card's size, but the page mounted the whole chat (list, conversation, composer) and then switched
to the card layout. A launch while the card was up only focused it. Every invocation also paid
for a new WebKit page.

**The model now.** This is a platform capability. The Assistant is its first user, and nothing
in it is Assistant-specific (`tests/resident-windows.test.js` drives a fake `org.example.QuickNotes`).
Since 2026-12-08 the Assistant is resident with only a `normal` mode: its warm window is the full
chat, shown instantly from the launcher; voice never uses it.

- **The manifest declares it.** `launch.window = { resident: true, modes: { normal: {width,
  height}, mini: {width, height, position?, component?} } }`, checked by
  `scripts/lib/app-package-manifests.mjs`. The older `launch.mini` is still read as the mini mode.
- **Prewarm.** Four seconds after the desktop is ready, `OsDesktopRoot` calls
  `DesktopAppRegistryRpc.prewarmResidentApps`. Each resident app the person keeps ready is
  launched with `startupIntent: "warm"`, which creates its window hidden (`create_window
  visible:false`). The URL carries `resident=1&warm=1&mode=normal`. Apps that are already open
  are skipped.
- **Show.** When a resident app is launched and its warm window is hidden,
  `DesktopAppRegistryService.showResident` pre-places the window for the mode and emits
  `app:resident-show {appId, windowInstanceId, mode, width, height, intent}`. The page
  (`ResidentWindowControl`) then does four things in order:
  1. mounts that mode's view (the app's `mountMode(mode)`);
  2. applies the mode's layout and size while still hidden (`WindowModeControl.prepare`);
  3. maps the window (`configure_window visible:true`);
  4. reports back and settles the compositor part: on top, every workspace, its corner.

  If the page doesn't answer within 600 ms (it crashed or was evicted), the launch falls back to
  an ordinary one.
- **Mode before first paint for cold launches too.** `?mode=` is set on every launch URL. The
  shell sets `data-window-mode` on its root before mounting and starts `WindowModeControl` in
  that mode.
- **Close hides, Quit closes.** The close button (`__appRequestClose`) and the app's own Close
  (`closeWindow()`) hide a resident window. Quit (`quitApp()`), Alt+F4 and crashes close it,
  and the page reports `gone`. While hidden, WebKit throttles the page's timers and drawing, and
  the app pauses its own (`onResidentHidden` / `onResidentShown`); the Assistant stops its 6 s
  reconcile timer.
- **Budget.** `ResidentWindows` (server) caps resident apps at 3 and 600 MB by default.
  - Over the cap, or for an app switched off in Settings, hidden windows are evicted, least
    recently shown first. Under `reclaim`/`critical` memory pressure (`MemoryPressureService`),
    every hidden window goes.
  - Eviction emits `app:resident-evict`, and the desktop destroys that window.
  - A window that is showing is never evicted.
- **Settings.** In Default Apps, "Keep apps ready" has one switch for the whole feature and one
  per resident app (`desktop-behavior.keepAppsReady` and `notReadyApps`).
- **Memory cost.** One extra WebKit web process per resident app, kept while hidden. That is
  about 120–180 MB RSS for the Assistant, estimated from other open app pages on the dev VM; it
  hasn't been measured with the Assistant hidden yet. That is the reason for the budget and for
  eviction under pressure.

**Likely next users (not converted):** Phone (an incoming call has to appear instantly), the
Media mini player (mini mode already, not yet resident), quick notes, and Calculator.

## 2. One Assistant surface

Decided 2026-12-03 (wireframes: Design canvas "Mini mode & one
Assistant"); moved out of a mini window into the system overlay on 2026-12-08 (decision above).
Since 2026-12-10 the voice surface is **the orb and its pill**:
a panel applet (`AgentTriggerApplet`) drawn as a small sphere, and a pill (`AssistantIsland`) that
opens beside the panel, under the orb, when the Assistant is active. The floating voice
card (`AgentVoiceCard`), its placement (`voiceOverlayPlace.js`) and its drag (`voiceOverlayDrag.js`)
are removed. The pill is still drawn by the voice overlay (`AssistantVoiceOverlay`) in the system
overlay; only its shape and place changed.

### 2.0 The orb and its pill

**Two surfaces, side by side.** The panel is a `Layer::Top` surface with an exclusive zone; the
system overlay is a full-output `Layer::Overlay` surface that respects it, so its viewport starts
exactly at the panel's inner edge (measured on a dev VM: Orion, 1536x864 logical at scale
1.25, a 48 px top panel, overlay 1536x816). The pill never sits on the panel: it
is a separate card one gap from the panel's edge, parallel to it, centred on the orb's column.

| Part | Drawn by | What |
|---|---|---|
| Orb | panel (`AgentTriggerApplet`) | The sphere, centred on the panel's content box, in a slot that spans the panel's whole thickness (the full-height opt-in below). It shows the Assistant's state by itself, with the pill closed. |
| Pill | overlay (`AssistantIsland`) | `--os-space-2` (8 px, `ISLAND_GAP_TOKEN`) below a top panel or above a bottom one, centred on the orb's column, all corners 22 px. Its border and glow show the voice state. |

Both use the `--os-island-*` tokens (themes.css), which follow the person's appearance like the launcher
and quick settings: dark values on `:root`, light ones under `[data-bs-theme="light"]` built from the
look's own light surface and text with a touch of the accent (2026-12-11: the pill had stayed dark
on a light desktop). The pill's styles write no colour of their own; `agent/tests/voice-island-theme.test.js`
keeps it so and measures the light pill's contrast for every look and accent swatch.

**Movability.** The pill is anchored to the orb: not draggable, no remembered position. Its fixed
home under the orb is what makes it predictable (the old card's drag and its Settings position are
removed; see Risks for the now-dead setting). When the panel moves to another edge (a desktop style
change, e.g. a top panel becoming a bottom taskbar at the same size), the panel calls each applet's
`onPanelContextChanged(context)` from `applyPanelSettings`; the orb takes the new context and publishes
its anchor again, and an open pill glides to the new edge. Size alone is not a signal for this: the orb's
ResizeObserver never fires when only the edge changes (2026-12-11, Orion → Windows).

**The bus.** Panel and overlay are two web views of one origin. They talk two ways at once, and
either is enough: through `localStorage` (`storage` events), and
through the server, because page storage can silently stop persisting (2026-12-10: WebKit 2.54.3
localStorage on `localhost:7070` stopped keeping writes in every shell page; a click then opened the
Assistant window, the orb kept spinning, and after a look switch the pill opened at the previous
look's orb). Keys and the event name are in the shared contract
`system-ui-server/src/client/core/AssistantIsland.js` (re-exported by `@appmage/app-sdk/voice`):

| Key / path | Written by | Holds |
|---|---|---|
| `appmage.assistantIsland.anchor` | orb | The slot's `{x, width, edge, thickness, visible, at}` in output coordinates; `visible` is false while a fullscreen window is active or the panel is auto-hidden. While the pill is out, a change is also relayed (`RealtimeAiRpc.relayVoicePill {kind: "anchor"}`). |
| `appmage.assistantIsland.request` | orb | A press: `{id, action: open\|close\|cancel\|toggle, at, anchor}`. The same press also goes to the server (`RealtimeAiRpc.openVoiceCard {action, source: "panel", requestId, anchor}`), which hands it to the overlay; the overlay acts once per `id` (it keeps the last 32) and ignores a stored press older than 5 s. |
| `appmage.assistantIsland` | overlay | `{open, state, voice, muted, notice, attached, edge, pill, at}`: the orb draws its state from it. Also relayed (`relayVoicePill {kind: "state"}`); the newest `at` wins. |
| `assistant:voice-pill` (socket) | server | `{kind: "state"\|"anchor", value, at}`, the relay of the two rows above to every page. `relayVoicePill` is system-only and not an agent tool. |

Rules: every press carries the orb's place measured at that moment, and the pill takes it over
anything held (no cached position survives a look, layout, panel or scale change). A press never
opens the Assistant window: if the pill has not answered in 6 s (`CONNECT_TIMEOUT_MS`), the orb goes
back to idle and logs a warning. Only a double click opens the window.

**A new call starts clean.** Opening a new voice session (a click, the wake word, or Escape then
reopen) clears the pill's previous transcript, shown card and strip state; they stay in the
Assistant's conversation (a double click away). Within a call, each new thing the person says
starts a new turn and the previous turn's card goes. A card arriving after the person has already
said something new (the agent's `show` runs behind the realtime voice; `agent:voice-show` carries
its turn's `turnStartedAt`) stays in the conversation and out of the pill. A request that is still
waiting for approval is never silently dropped, which matches `AgentToolLoop`: a paused turn waits
until it is answered, and asking something new withdraws it (`agent:approval-withdrawn`, "You moved
on before answering, so it was not done."). So the pill keeps a still-waiting request at the top,
marked "From your earlier request" (checked against `AiAgentRpc.getActiveTurnStatus` on open), and
when the server withdraws it, the pill shows a "Not done" note instead.

**Automation contract.** Tooling (Studio video takes, `os-cfg ui` batches) addresses the pill by data
attributes, never class names. The pill root carries `data-assistant-voice` and the live values
`data-open` ("true"/"false"), `data-state` (idle, connecting, listening, thinking, preparing, working,
speaking, approval, muted), `data-turn` (idle, generating, pendingApproval), `data-turn-id` (a number that rises with each new turn and each new call) and `data-shown`.
Controls carry `data-voice-action` (approve, deny, end, close-shown), and parts carry
`data-voice-part` (approval-title, approval-detail). Approve and Deny stay inside
`data-human-only`, and tooling only ever clicks the rendered buttons.

**Geometry (`islandGeometry`).** Pure, tested over 9,000+ cases (panel thickness 32 to 64, scale 1
to 2, both edges, viewport widths 390 to 2560, gaps 4 to 12, orb anywhere): the pill never overlaps
the panel's rectangle; the space between them is exactly the gap token, the whole width along; the
pill is centred on the orb's column to the last bit (the panel lays the slot out at fractional CSS
px, e.g. x = 175.265625, and the pill uses that value unrounded); near the screen's side it is kept
8 px inside, and a side that would come within a corner of the slot's side lines up with it exactly
(no sliver). Detached (no visible panel, fullscreen app, auto-hidden or side panel): a whole pill
8 px from the edge, with the small orb in its head.

**Height.** It grows to fit its content (68 px listening with no words, 91 px with one line of words, 114 px with two,
more with an approval, a shown result, an error or a notice) up to 60% of the work area's height
(`ISLAND_MAX_SHARE`), then the content below the head scrolls inside: a thin visible thumb and a
fade on the side where more is hidden. Approval details wrap in full (no ellipsis), and
Approve / Deny stick to the bottom of the scroller, so no button is ever cut. Width 360 px, 420 px
with an approval, a shown item or the type box.

| Look (desktop style) | Panel | Thickness | Orb slot | Sphere at rest / active | Pill opens |
|---|---|---|---|---|---|
| AppMage (Orion) | top | 48 | 40 | 24 / 29 | 8 px below |
| Windows (Redmond Mica) | bottom | 48 | 40 | 24 / 29 | 8 px above |
| Mac (Cupertino Silk) | top | 32 | 24 | 16 / 19 | 8 px below |
| Ubuntu (Yaru) | top | 32 | 24 | 16 / 19 | 8 px below |
| Classic (Platinum) | top | 48 (40 px surface) | 40 | 24 / 29 | 8 px below |
| Neon (Synthwave) | top | 48 (40 px surface) | 40 | 24 / 29 | 8 px below |

**Desktop icons clear the pill.** The desktop's default icon grid starts lower where the pill, open in
its default state, would cross the icon column: top inset = gap + the pill's default height (68, measured) +
gap (`islandIconTopInset`), so 76 px instead of 24 in Orion and Ubuntu. In the Mac look the orb is at
the right and in the Windows look the pill rises from the bottom, so their grids do not move. Only
default positions (and Align) use it; icons a person placed keep their saved positions. The desktop
re-lays out default icons when the orb moves (a look change).

**Full-height applets (generic opt-in).** An applet that declares the instance field
`panelSlot = "full-height"` gets `data-panel-slot="full-height"` from `OsDesktopPanel`; `themes.css`
stretches its section and the slot to the panel's whole thickness with no vertical margins. Its
neighbours keep their own margins and stay centred (checked in all six looks: their centres do not
move). Hover, active and focus highlights are the applet's own and stay inside its slot.

**States.** Active never looks like idle: at rest the sphere is small, a little muted and still (no
animation, no level listener); active it grows by a fifth, brightens and glows, a ring surrounds it,
and its colour shifts per state, so the state reads with the pill closed and under reduced motion
(the motion stops, the ring and colour stay).

| State | Orb | Pill border and glow | Pill content |
|---|---|---|---|
| idle | small, muted, still, no ring | hidden | |
| connecting | bright; dashed ring turning | accent arc turning | "Connecting" |
| listening | bright accent; a ring opening with the microphone level | accent ring, brighter with the voice | the person's words as heard |
| thinking / preparing | accent-to-info colour; a comet swirling round it | accent and info chasing round the edge | "Thinking", the step |
| working | amber; amber dashed ring | amber arc turning | the step, percent, background agents |
| speaking | info colour, pulsing with the voice that plays | info ring and glow pulsing with the voice | the reply word by word |
| approval | amber, ring beating | amber, beating | the approval card |
| muted | grey, dashed ring | dim ring, no glow | "Muted" |
| notice | red ring | red ring | the notice |

**Timings.** The orb turns active on the press (optimistic); the pill is revealed from a strip as
wide as the orb's column at its panel-side edge to full size: clip path, 320 ms,
`cubic-bezier(0.16, 1, 0.3, 1)`; content fades in 90 ms after. Retract 240 ms into the same strip.
The caption fades 4 s after a turn ends; the pill retracts 1.2 s after voice ends with nothing
showing (4 s if words are showing), never while an approval, the type box, a shown item or a notice
is up. Reduced motion: no animations, instant changes.
Measured on a dev VM: press to pill open 24 to 39 ms warm, 121 ms the first time;
the voice session's start request 320 to 340 ms, sent before the first frame.

**Presses.**

| Input | Does |
|---|---|
| Click / tap | Talk: voice starts at once (no waiting to tell a double click), the pill opens. While active: stop. |
| Double click / double tap (500 ms, 16 px) | Opens the Assistant window. The first click's voice is cancelled quietly (no sound, the pill retracts instantly). Cost, measured with a 250 ms double click: the voice start had been sent (the session was not yet live, 320 ms to start), so one STT session is opened and closed; no audio was played and nothing reaches the conversation. |
| Right-click / touch long press (550 ms) / menu key | The Assistant menu (`openShellOverlay("agent")`). |
| Super+A | Opens the Assistant window. Super+Shift+A and the wake word start voice (unchanged). |
| Hover / focus | Tooltip and accessible name: "Assistant: click to talk, double-click to open. Right-click for the menu" (or "click to stop"); a focus ring in the accent. |
| Tap on the pill's words | Opens that conversation in the Assistant window. |
| Escape | Closes the pill and ends voice (see Escape below). |

**Escape.** The overlay keeps keyboard mode none, so no app loses focus when the pill opens, and its own
`keydown` never sees Escape. While the pill is out the overlay asks the session server to hold Escape
(`RealtimeAiRpc.holdVoiceEscape {on}`, system-only, not an agent tool). The server
(`system-ui-server/src/server/desktop/AssistantEscapeKey.js`) opens its own Wayfire IPC connection and
registers `command/register-binding {binding: "KEY_ESC", "exec-always": true}`; each press arrives on that
connection as a `command-binding` event with its binding id and becomes a close request to the overlay
(`assistant-voice:open {action: "close", source: "escape"}`), which ends voice and retracts the pill.
Letting go closes the connection, which removes the binding. The overlay holds it only while the pill is
out, and lets go while the type box is open (the composer has the keyboard and its own Escape: leave
typing), while a menu or other overlay is open (`overlayBus().openMenu()`: its Escape), and when the pill
retracts. A hold lasts at most 10 minutes without renewal. Checked on a dev VM with a
real key press (QEMU `sendkey esc`) from listening, thinking and speaking: the pill retracts, the
session ends, the focused window stays focused.

*Accepted trade-off:* while the pill is out, Escape goes to the Assistant, not to the
focused app; an app that needs Escape at that moment gets it once the pill has retracted (one more
press). Without a hold (pill hidden) Escape is never touched.

**Commands.** Orb (desktop shell): `desktop.agent.orb.state`, `desktop.agent.orb.talk` (one click),
`desktop.agent.orb.open` (double click). Pill (Assistant): `agent.voice.state` (state, rectangle,
timings), `agent.voice.open {voice}`, `agent.voice.close`, `agent.voice.mute {muted}`,
`agent.voice.interrupt`, `agent.voice.type {on}`, `agent.voice.send {text}`,
`agent.voice.shown.dismiss`, `agent.voice.open-chat`. `agent.voice.orb` is removed. There is no
approval command: approvals are human-only.

**Parity with the voice card** (each row has a test in `agent/tests/voice-island.test.js`).

| Voice card | Orb and pill |
|---|---|
| Orb (listening), ring (thinking), level bars (speaking), state word | The panel orb's states above; the pill's border, bars and state word |
| Live transcript, spoken-word caption | Two lines: the person's words live, then the reply in step with the voice; fades 4 s after the turn |
| Mic on/off | Mute button (hover/focus controls) and `agent.voice.mute` |
| Interrupt while speaking | The primary button and `agent.voice.interrupt` |
| Type (one-line composer, mic pauses, 20 s idle, Escape) | Type button, the same composer; the pill widens |
| Approvals inline; elevation and secrets to the full window | The same, inline in the pill, details in full, buttons always in view |
| Shown items (`show`) and Dismiss | The same, in the pill (scrolling inside past 60% of the work area); `agent.voice.shown.dismiss` |
| Open the full Assistant | Tap the words, the expand button, a double click, `agent.voice.open-chat` |
| End voice / Close | End button, a click on the orb, Escape, `agent.voice.close` |
| Step, percent, background agents, notices, voice unavailable | The same lines in the pill; the orb's ring |
| Ending: stays 8 s | Retracts 1.2 s after voice ends (4 s with words), stays for approvals, typing, shown items, notices |
| Shrink to the orb | Not needed: the orb is always in the panel |
| Drag and a chosen position (`assistantPosition`) | Removed: the pill is anchored to the orb; the Settings row "Voice card position" and the default are gone |

**Spark (the avatar)** no longer shows the spoken words in its bubble: the pill holds them; Spark
lip-syncs and acts. Its bubble stays for its other text.

**Risks and limits.**
- *Fractional scale.* GTK renders the panel and overlay at 2x and the compositor scales to 1.25;
  the pill's edges are placed in the same CSS coordinates as the orb's slot, so they land on the
  same device pixels as the slot does.
- *One output.* The overlay is on one output; an orb on a second monitor's panel opens the pill on
  the overlay's output, detached.
- *Classic and Neon* lay out a 48 px panel element in a 40 px surface (their panel content sits 4 px
  off the surface's centre, the neighbours too); the orb follows its neighbours. Not part of this
  change.
- *Double-click cancel* still opens a speech-to-text session for about a quarter of a second;
  holding it server-side until the double-click window passes would remove even that.
- *Remote and phone viewers* get the same pill (it fits a 390 px wide screen with 8 px each side).
- *Not yet changed (outside this request's paths):* Settings AI -> Agent "Voice card position"
  (`assistantPosition`) no longer has an effect; `RealtimeAiRpc.openVoiceCard`'s source enum lacks
  `panel`; Studio take scripts still use the `aga-vc-*` class names, which the pill keeps.

**The voice overlay.**

| Part | How |
|---|---|
| Where it lives | The Assistant app contributes it: `app.json` `contributions: [{kind: "component", id: "voice-overlay", host: "shell:system_overlay", entry: AssistantVoiceOverlay}]`. `OsSystemOverlay` (the desktop's always-mapped `Layer::Overlay` layer-shell surface, above fullscreen windows) mounts it when the desktop is idle, or on its first request. It is *ambient* (`AMBIENT_CONTAINERS`): opening or closing a menu never hides it. |
| Views | `hidden` and `pill`. |
| Opening | The orb's press over the bus, or one server call, `openAssistantVoice` (`system-ui-server/src/server/desktop/AssistantVoiceSurface.js`), which emits `assistant:voice-overlay {action: open\|toggle\|close, source, activationId}` to the registered overlay host. No window is created, launched, resized or focused. With no desktop overlay it fails with `VOICE_SURFACE_UNAVAILABLE` (no window fallback). Voice starts first, then the pill is shown. |
| Pointer | Only through `OverlayInteractionRegionManager`: the pill's rectangle is registered as `assistant-voice` (released when hidden). After any menu closes, `closeActiveSurface` re-pushes every registered rectangle. |
| Keyboard | `none` except while the type box is open: then `exclusive` through `OsSystemOverlay.setAmbientKeyboard`, given back when typing ends, after 20 s without a key, or when the overlay hides. |
| Cost | No window and no WebKit page: a few DOM nodes in the overlay page that is already running; the socket listeners are attached only while it is shown. |

**Entry points (all go to the overlay).** The wake word and the avatar's double-click
(`RealtimeAiRpc.openVoiceCard`, and `launchApp(org.appmage.Agent, {intent: voice})` from
`WakeActivationService`), the voice shortcut **Super+Shift+A** (`DesktopShortcutService` action
`voice`, bound in `wayfire.ini` and added to older files by `ensureCaptureBindings`), the
launcher's voice entry, and any `launchApp` of the Assistant with a voice intent.

**The Assistant window's own buttons stay in the window.**

| Button | What it does |
|---|---|
| Voice conversation (`aga-voicemode-btn`, Ctrl+Shift+V) | A voice conversation **in the thread open in the window**, shown in that window's timeline (the embedded voice panel: orb, status, waveform, mute, interrupt, end). `OsAgentApp.toggleVoiceMode` -> `startVoiceMode` -> `AssistantVoiceSession` (`voiceSession.js`, the same code the overlay uses) with the window's `threadId`, its rows in the window's messages. It never calls `openVoiceCard` and never resizes the window. |
| Mic (`aga-mic-btn`, "Voice input") | Dictation: records, `AiAgentRpc.transcribeAudio`, puts the words in the message box. No voice call. |

The pill's "Open the full Assistant" opens the full window on the Voice conversation; a running
call stays in the pill.

- **Look and content.** See 2.0: the pill, light or dark with the appearance, with the state word, level bars and
  a two-line caption; controls (mute, type, open full, end; interrupt while speaking) show on hover,
  focus and touch.
- **Spoken-word caption.** While the reply is spoken the caption holds the whole
  reply, two lines tall, scrolling with the voice: words already said are bright, the word being
  said is marked in the accent colour, the rest is dimmed. Our TTS returns no word times (checked
  2026-12-04: neither Deepgram Aura `/v1/speak` nor Flux `/v2/speak` sends word timings), so the
  position is computed on the server (`SpokenWordsTracker`, next to `PipeWireVoiceSession`):
  audio actually handed to the speaker minus what is still queued gives the time played; each
  clause's end is an exact anchor (Deepgram's `Flushed` reply to the per-clause `Flush`, or one
  local-TTS sentence buffer, via `streamSpeech({ onClauseEnd })`); inside a clause the words are
  spaced evenly, and only the clause still arriving uses a learned speaking rate. A playback flush
  (barge-in) freezes the caption where the audio stopped. Events: `agentResponse`
  `{type:"speech_progress", utteranceId, charIndex, text?, cut?}` about 8 times a second while
  playing; the text is sent only when it grew. Verified live on the test laptop, 2026-12-04 (Deepgram
  voice, an 80-word answer: the mark advanced word by word, about 16 characters a second, and the
  caption scrolled).
- **Approvals.** Inline card with Approve / Deny and "Details in the full window". Approvals are
  given on screen only, **never by voice**. Elevation, secret and privileged requests
  always send the user to the full window. While an approval waits the type box is hidden.
  Verified live (test laptop, 2026-12-03, then still a mini window) on typed turns in the card with voice on: a shell command was
  approved on the card (the card grew to 400 px, then back); "run id as administrator" showed no
  Approve/Deny, only "Open the full window to approve", which opened the full window on the Voice
  conversation where it was denied.
- **Steering.** A message typed while a turn runs joins it, also from the card; the
  caption then shows the reply, not the correction. Two fixes made this work: a steer is accepted
  from the moment a turn starts preparing (`AgentToolLoop.beginTurn/endTurn`), and the session
  server no longer holds a window's later RPCs until a long one ends (see
  [RPC, events and UI automation](../../../../developer/runtime/rpc-events-and-ui-automation.md)).
- **Thread.** Voice always talks on the **Voice conversation** (`avatar-live`, listed as "Voice" in
  the conversation list), and text typed in the panel goes there too. A chat in the full Assistant
  window on another conversation runs at the same time: the two never share a turn.
- **Ending.** When voice ends the pill retracts into the orb (timings in 2.0). A pill the Assistant
  opened to show something without voice stays. It stays while an approval is waiting.
- **The Assistant ends calls itself.** Tool `end_voice`: after a goodbye it says its part, then the
  engine hangs up once the queued audio has played (`hangup {afterPlayback}` -> PipeWire session).
- **Speech-shaped replies.** `VOICE_CONVERSATION_PROMPT` tells the model it is on a call: short,
  plain speech, no markdown or URLs, one question at a time. Phone calls (`callIntent`) keep their
  own prompt and do not get `end_voice` or `show`.
- **Showing instead of reading out.** Tool `show` puts a bounded item (list, table, text, code, link,
  file, image) on the panel (`agent:voice-show`); long things open in their app with `arrange_windows`.
  The same items stay in the conversation: the full window renders them under the reply
  (`shownItems.js`, re-applying the server's bounds to the stored arguments).
- **The avatar** stays a desktop companion: lip sync from the playback level (the spoken words are
  in the pill, not in its bubble, since 2026-12-10), double-click opens the voice pill. The playback level is emitted when the audio is heard, not when it is queued: each
  chunk is cut into 40 ms frames scheduled at queue position + 170 ms output latency
  (`PlaybackLevelSchedule`), so the mouth no longer runs ahead of the voice. Its own chat card (`AvatarLiveChatWidget`)
  is removed.
- **Narrow windows.** Below 680 px wide (the side panel) the full Assistant hides its conversation
  list; a header button slides it in over the conversation.

## 2a. Work-along: the Assistant arranges windows

When the Assistant works in an app (a document it opened, a settings page, a 3D scene), it places
itself and that app so the user can watch the changes and keep working (2026-12-03;
also a demo moment). Wireframe board 4.

- **Tool `arrange_windows`** -> `DesktopWindowRpc.arrangeWindows` -> `WindowLayout`. Layouts, never raw pixels: `side-by-side` (app 70 %, Assistant 30 %, min 340 px,
  full height), `app-focus` (app fills the work area, the Assistant's window is minimized through
  `wm-actions/set-minimized`; voice stays in the overlay), `split`
  (two apps), `restore` (every window it moved goes back). Main display, inside the work area.
- **Rules.** Only windows the Assistant opened or the user named. No approval (moving a window is
  harmless and undone by `restore`). A window the user moves is left alone for the rest of the task.
  Settings switch "Let the Assistant arrange windows" (on by default).
- **The avatar steps out** (hidden, not disabled) while windows are arranged and returns on
  `restore` or after 15 minutes (`avatarWorkAlong.js`); an avatar the user hid is never shown.
  Stepping out hides the avatar's layer and removes its click region (`AgentAvatarLayer._setVisible`);
  until 2026-12-04 only a state flag changed and the last WebGL frame stayed over the work.
  side-by-side and app-focus leave no free space, so the avatar always steps out for them.

## 2b. The avatar acts out the turn

With "Let the Assistant animate the avatar" (Settings > Avatar, on by default) the avatar shows
what the Assistant is doing, driven by the turn's own broadcasts, never by model calls
(`avatarTurnCues.js`: `cueFor` maps one event to a cue, `AvatarTurnPerformer` plays it):

| Event | Avatar |
|---|---|
| first step of a turn (`agent:tool-activity` started) or the user's final voice words | Thinking face, "ponder" (once per turn) |
| `agent:approval-request` | Surprised face, "look_around" |
| a step denied or refused | "shake_head" |
| turn ends with an answer | happy; "thumbs_up" after work, "nod" for a plain answer |
| turn ends after a failed step / with an error | "shrug" (neutral / sad face) |
| stopped or interrupted | neutral face |

Gestures are at least 2.5 s apart; one that comes too soon waits for the gap (only the newest
waits), so the closing thumbs-up is never lost. Faces only with Reduce Motion. Nothing plays
while the avatar is hidden or stepped out, for sub-agent threads, or for `avatar_control` steps
(the model is driving it then). Verified live on the test laptop, 2026-12-04: chat turns (a file list,
`date`, a failed read, a write with approval), a side-by-side edit with restore, and a voice turn.

- **Commands first, the UI when watched.** `WORKING_IN_APPS_PROMPT`: the Assistant prefers an app's
  typed commands (`os_semantic_ui`, the actions catalog, RPC), which are exact and still update the
  open window live; it works through the visible UI step by step when the user asks for that
  ("show me", "interactively", a demo or a lesson) or the context calls for it.
- **Verified live (test laptop, 2026-12-03):** "Open ~/Documents/... in the Text Editor and, while I watch,
  add two lines, then save" -> one batched permission, `arrange_windows side-by-side`,
  `text-editor.document.open`, `append-plain-text`, `document.save` through the open window,
  `arrange_windows restore`.
- **Reduce Motion** (Settings > Appearance) makes every window move one jump instead of a glide.

## 3. Screen-edge glow

A highlight around the whole screen edge that any feature can light to get the person's attention
(an alert, an important notification, a recording): `ScreenEdgeGlow` (desktop-shell overlays),
drawn in the system overlay and never an input region, so clicks pass through.

- **API.** `show({reason, tone, toneB, motion, durationMs})` and `hide(reason)` on
  `OsSystemOverlay.edgeGlow`, and the commands `desktop.edge-glow.show`, `desktop.edge-glow.hide`,
  `desktop.edge-glow.state`. Tones are theme tones only (`accent`, `info`, `success`, `warning`,
  `danger`); motions `steady`, `breathe`, `shimmer` (two tones) and `pulse` (follows `level()`).
  Several reasons may hold it; the latest shown wins and the one before returns when it is hidden;
  `durationMs` (at most 10 min) puts it out by itself. Reduced motion: a still border.
- **Voice no longer lights it by default**: the voice state is the pill's own
  border and glow (2.0). `VoiceEdgeGlow` (with its pure state machine `voiceEdgeGlowState.js`) is kept
  as an opt-in voice source for it: listening breathes in the accent, thinking shimmers accent and
  info, speaking pulses with the playback level; another session's events are ignored, and after a
  reconnect it asks `RealtimeAiRpc.getVoiceSessionStatus` and goes off if the session is gone.

Limits: the system overlay is one layer surface on the default output and stays below the top
panel, so the glow frames the work area of the main display. Every output would need one overlay
per monitor.

## 4. Proof app: Media

Media's picture-in-picture buttons (the video overlay's and the playback bar's,
command `playback.pip.toggle`) now mean the OS mini window: WebKitGTK has no browser PiP here,
so the old browser-PiP code was removed. Mini is 480×300 at the "Mini window position"
(default bottom-right). A playing video fills it with its own controls (Media switches to the
Video view and goes back to the previous view on Expand); with music only the playback bar shows.
Verified live on the test laptop, 2026-12-03: a VP8 test clip kept playing through
1140×760 -> mini -> 1140×760.
