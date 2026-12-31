---
title: Rust Shell Global Dialog Bridge
status: draft
date: 2026-06-19
description: Technical preview documentation for Rust Shell Global Dialog Bridge.
guide: architecture
version: 0.1.1
last_updated: 2026-12-24
maturity: planned
---

# Rust Shell Global Dialog Bridge

## Purpose

AppMageOS needs one trusted prompt surface for shell-owned decisions: privilege
requests, destructive confirmations, blocking OS errors, and future questions
that must not be impersonated by ordinary web app content. The Rust shell owns
this surface and exposes a small JavaScript capability to trusted WebKit windows.

This is not a general app modal framework. Product UI can still render normal
in-page modals, but security-sensitive prompts must use the Rust dialog bridge.

## Runtime Shape

Every window of the system's own pages, and an installed app's window, receives:

```js
window.AppMageDialog.alert(message, options)
window.AppMageDialog.confirm(message, options)
window.AppMageDialog.prompt(message, options)
window.AppMageDialog.request(payload)
```

The injected API posts requests to the native `appmageDialog` script message
handler. Rust opens a GTK layer-shell overlay window containing styled WebKit
HTML, collects the response, closes the overlay, and resolves the original
Promise in the requesting page.

The bridge is currently wired into:

- login and lock shell windows
- the desktop root WebView
- dynamic shell subwindows such as launcher, quick settings, calendar, and new
  settings pages
- overlay windows
- standalone app windows started by the shell supervisor

## Security Boundary

An OS dialog names its requester from what the shell knows about the window. Request
fields are data: they are escaped or applied as properties, never written into markup
or script.

| Window | Channel to the OS dialog | Shown as | May ask for a password |
| --- | --- | --- | --- |
| The system's own pages | yes | the request's own text | yes |
| An installed app | yes | the app's name and where it came from, from its install record | no |
| A web app, an Experience | no; `alert()`, `confirm()` and `prompt()` only | the app's name and its site | no |

- `Requester` (`shell/src/bridge.rs`) is given where the window is made. `Requester::vet`
  replaces the name, purpose and scopes of an app's request and refuses a password,
  a sensitive or a transactional one; the app gets a cancelled answer.
- **Only the system speaks under the system's name.** The title of an app's dialog is always the
  app's name; a title the app asks for becomes the first line of the text. The window for
  `<input type=file>` has the app's name as its title. The system's file picker, permission
  questions and notifications name the app from its install record. A package whose name reads as the
  system's ("AppMage…", "System") or holds control characters is refused, and a program that
  notifies over the session bus under such a name, or without one, is shown as "App"
  (`permissions/SystemName.js`). `scripts/check-shell-bridge.mjs` fails when one of these is missing.
- A page answers and closes only the dialogs it opened. An app's request is answered as
  cancelled while somebody else's dialog is open, so it never takes that one's place.
- A theme value is used only when it is one colour, gradient or filter
  (`page_text::style_value`), else the default.
- The dialog document has `default-src 'none'` and runs only the shell's own script and
  style. Its view refuses every permission and has no media.
- Every value the shell writes into a page or a script goes through `page_text.rs`;
  `scripts/check-shell-bridge.mjs` fails on one that does not.

The dialog window is native-shell-owned. The user-facing prompt surface is not an app-provided
`window.prompt()` or arbitrary DOM, so privileged prompts can use a consistent
visual language and avoid app-level spoofing.

The dialog does not grant privileges by itself. It only gathers explicit user
intent or credentials. Authorization remains centralized:

```text
web surface requests action
  -> Rust dialog collects consent/password when needed
  -> OS RPC validates OS session token
  -> OSElevationService validates sudo/password policy
  -> scoped elevation token is issued
  -> privileged RPC checks token scope
  -> OSPrivilegedActionService runs fixed actions only
```

Apps must not send raw commands to privileged services. Privileged capabilities
remain action IDs, scopes, and locked-down systemd/polkit/root-helper paths.

## Elevation UX

The first consumer is "Run as Administrator" for trusted OS apps such as
Settings. When the elevation service reports that a password is required,
desktop client code calls:

```js
await window.AppMageDialog.prompt("Enter the administrator password.", {
  title: "Administrator Privileges",
  placeholder: "Password",
  password: true
});
```

If passwordless sudo is available, no prompt appears and the elevation token is
issued directly. If sudo requires a password, the Rust prompt collects it and
the service validates it. The token is scoped to the app/window lifetime and
requested scopes; it is not a root browser session.

## Design Rules

- A question dims the whole screen and its card stands in the middle; a size limit applies to
  the card, never to the dimmed layer.
- Use the Rust dialog bridge for OS-level prompts, privilege prompts, and
  destructive shell confirmations.
- Keep normal app workflow modals inside the app when no OS trust boundary is
  involved.
- Do not add privileged decisions directly to app code. App code requests
  elevation; backend services authorize and execute.
- Never call `window.alert()`/`confirm()`/`prompt()` from first-party code (see
  *Script dialogs* below); `tests/no-script-dialogs-in-client.test.js` fails on
  one.
- A new shell window of ours calls both `inject_dialog_api()` and
  `setup_dialog_bridge()` before loading content. A window of anybody else's page calls
  `route_script_dialogs()` with the name the shell has for it.

## Script dialogs (`alert`/`confirm`/`prompt`/`beforeunload`)

Found 2026-12-07: "Leave the account" showed WebKitGTK's stock GTK question.
WebKitGTK shows its own unthemed GTK dialog for any `script-dialog` signal left
unhandled. Three layers keep it from ever appearing for our pages:

1. **Callers use the OS dialog, awaited.** A `DesktopComponentBase` (every app
   shell, the Settings shell) calls `this.confirmDialog()`,
   `this.destructiveDialog()`, `this.promptDialog()` or `this.alertDialog()`. A
   plain helper class imports `appDialogs` from `@appmage/app-sdk/component`
   (`system-ui-server/src/client/core/AppDialogs.js`: same
   `AppMageDialog.request()` contract; message, title and labels are
   translation keys, `vars` fills placeholders after translation). An
   `AppShell` app uses its in-window `ask()`/`askText()`. Destructive
   questions (leave, delete, block, start over) use the destructive style.
   A question whose second button is a real answer, not Cancel ("Continue
   without your AppMage Account?": Sign in / Continue without), uses
   `this.askDialog()`: it resolves `"primary"`, `"secondary"` or
   `"dismissed"` (Escape, close, timeout). It sends `secondaryAnswers: true`;
   the shared dialog (`OsUnifiedDialog`, action `secondary`) and the native
   fallback dialog then answer `false` for that button and `null` only for a
   dismissal. Without the option the second button is Cancel and resolves
   `null`, as for every other caller.
   `tests/no-script-dialogs-in-client.test.js` scans every first-party
   `client` source and fails on a direct `window.alert/confirm/prompt` call.
2. **Shared client guard.** `core/ScriptDialogGuard.js`, installed by
   `ApplicationClient` on every first-party page, sends `alert()` to
   `AppMageDialog.alert()` (no answer needed, so it no longer blocks the page)
   and logs every `confirm()`/`prompt()` with its caller through `Logger`.
   Those two must answer synchronously, which no async dialog can, so they
   continue to WebKit and layer 3 answers them.
3. **The shell answers WebKit's `script-dialog`.** `setup_dialog_bridge()`
   calls `route_script_dialogs()` (`shell/src/bridge.rs`) for every WebView it
   bridges: desktop root, component windows and layer surfaces, overlays,
   native app windows, login and lock, and installed `.appmage` apps. A web app's
   window gets `route_script_dialogs()` alone. The Browser chrome in
   `browser_process.rs` uses the same `setup_dialog_bridge()` call once
   when creating its WebView. The handler returns `true`, keeps a ref to the
   `WebKitScriptDialog` (the Browser's pattern for content tabs) and shows
   the trusted native themed dialog (`show_native_dialog` with a
   `DialogReply::Script`). The answer is given with `confirm_set_confirmed`,
   plus `prompt_set_text` for a prompt, then `close()`. If the dialog window
   goes away unanswered, the script dialog is answered as cancelled, so a page
   is never left blocked. The asking page is blocked inside WebKit at that
   point and cannot reach its translator or the session dialog surface, so
   these labels stay English (`OK`, `Cancel`, `Leave`/`Stay` for
   `beforeunload`) and the theme is the default. First-party code never
   depends on this path. It is the safety net, and it is the path third-party
   pages take. The Browser's **content tabs** are excluded: they already send
   their script dialogs to the browser chrome's in-page overlay.

Rust tests: `script_dialogs_map_to_os_dialog_requests` and
`every_first_party_webview_routes_script_dialogs`. The second fails if a shell
WebView is created without the dialog bridge, or if the bridge stops routing.

## A page that waits for our dialog is not "not responding"

`window.print()` and the script dialogs stop the page until the person answers. The shell watches
every page that doesn't answer (`shell/src/responsiveness.rs`), so:

- A dialog of ours that stops its page holds an `Asking` (`responsiveness::asking(&view)`) as long as
  it is open. The print dialog of every watched page and the script dialogs do; a new one of this kind must too.
- While it is held, the page is only looked at again later: no notice, no reload of the desktop's own pages.
- For printing, the wait ends when WebKit reports "finished" or frees the print operation (Cancel). Limit: after
  Print is pressed it lasts until the pages are drawn, so a page that hangs just then is not reported.
- An answer that comes after a check was given up still counts. "… isn't responding" goes away by itself
  as soon as the page answers.

## Confirmed long actions: visible progress

Found 2026-12-07: after "Leave the account" was confirmed, the card stayed
static for a while. Every confirmed long action runs through `runWithProgress`
(`core/ProgressAction.js`, exported from `@appmage/app-sdk/component` and as
`DesktopComponentBase.runWithProgress(button, label, fn)`):

- It disables the control at once, so a second press does nothing.
- After about 150 ms (quick actions do not flicker) the control is marked
  `aria-busy`, shows a spinner and the step's label, and the step is announced
  through one shared polite live region.
- `fn(step)` can rename the current step.
- A thrown error, or a result with `ok: false`, comes back as
  `{ ok: false, error }` and is announced assertively. The caller shows it.

A component that repaints from its own state passes `target = null` and an
`onChange` callback. The AppMage Account and sync cards in Settings work this
way. Leaving the account names the server's steps, sent as
`appmage-account-progress` events by `AppMageAccountService.releaseMachine`
(`portal`, `leave-here`, `done`), then "Updating the account details…", then
a success or error line. The same applies to join, sign out, use a login,
remote access on/off, picking the remote user, and every sync action.

Leaving was slow mostly because of repeated root-helper round trips, not the
portal. `AppMageAccountService.machine()` called `OSSupernet.getStatus()`, and
each call runs `appmage-rootctl supernet status` (up to 15 s each) plus a
machine-agent check, only to learn `enrolled`/`machineId`/`subscriptionId`,
which `OSSupernet` already holds in memory. Leave did this twice, the card's
refresh did it twice more, and `detach()` ran `supernet down`, a further
status call and `remote-agent-clear` one after another. Now:

- `machine()` reads the in-memory enrollment.
- `detach()` skips the unused status call. Since the mesh cutover it runs only
  `remote-agent-clear` (Root1 turns the mesh off with it); there is no separate
  VPN `supernet down` step any more (appmage-mesh-network.md P4-AC8).
- `status()` asks the portal for remote logins, AI usage and the plan in
  parallel.

`releaseMachine` logs the per-step timings
(`released … in N ms {"portal":…,"leave-here":…}`). Tests:
`system-ui-server/tests/appmage-account-progress.test.js`,
`settings/tests/appmage-account-card.test.js` and
`settings/tests/account-sync-card.test.js`.

## Test Coverage

Rust unit tests cover:

- the injected bridge exposing `AppMageDialog`, the native handler name, and the
  resolver
- dialog HTML escaping untrusted text before rendering
- alert dialogs avoiding unnecessary inputs and cancel controls

Integration testing should verify that Settings can request elevation through
the native dialog after `just sync`.
