---
title: OS UI Controller
description: Controller protocol for observing and operating every AppMageOS web-native surface.
status: active
date: 2026-06-30
guide: architecture
version: 0.1.0
last_updated: 2026-12-25
maturity: concept
---

# OS UI Controller

Panel inventory includes the managed `componentInstanceId` of each mounted dock
and Window Controls owner. Their command scopes are independent from the panel;
use that incarnation when repeated placements make command discovery ambiguous.
Retiring an applet does not retire the panel's state/toggle commands. Existing
applet/dock and native window incarnation guards remain required by their input
schemas; a controller identity alone does not select a repeated placement.

`os-cfg ui wait-ready <surface>` requires a unique registration whose
`readinessPhase` is `ready`. A registered controller or document `readyState`
of `complete` is not proof that asynchronous application initialization has
finished. Multiple logical-name matches fail with `AMBIGUOUS_TARGET`; use an
exact `controllerInstanceId`. Readiness timeout reports `TARGET_NOT_READY`.
Execution still resolves and locks controller/generation independently; a
successful readiness wait is not a persistent lease on that target.

This distinction follows the document-level [readyState definition](https://developer.mozilla.org/en-US/docs/Web/API/Document/readyState),
not an assumption that browser load completion implies application readiness.

## Contract

### Managed dialogs are not protected native prompts

Ordinary `AppMageDialog.request` calls can use the existing registered overlay's
`dialog` component; file selection uses `resource_picker`. Inspect the installed
path rather than assuming every request creates an unregistered native WebView.
The source application comes from the controller's registered application
context, not generic `ApplicationClient.config`; that client describes the shared
server. This attribution is target metadata, not a new authorization boundary.
Pre-initialization/system surfaces retain the existing config/dataset fallback.

A controller generation identifies the overlay WebView, not its current popup.
An automated ordinary dialog step must also match the transient request ID,
generation and authorized source app/window immediately before the rendered
control is activated. Verify the actual domain result after dispatch. Never
substitute a dialog resolver/result RPC for a click. Secret/password entry stays
on the protected native bridge; native fallback, polkit and trusted-gesture
clipboard approval remain human gates.

A test reproduced Text Editor's correctly attributed Save As picker followed by
a misattributed `org.appmage.System` Replace dialog on 2026-10-21. The fix corrects
the native bridge lookup and tests the actual injected JavaScript, including
secret isolation, stale results and native fallback. Source/native unit tests
are not installed deployment proof: a native refresh and fresh end-to-end
Replace test remain necessary before claiming that gate passed.

### Human-only controls: approvals the Assistant cannot press (2026-12-07)

An approval in our own UI is the person's answer: "Allow <computer> to sync?",
an app's first-use permission (Don't allow / Allow once / Always allow), the
Assistant's own Approve/Deny, the session-end question, Wallet's reveal/copy
prompt, a store update's "Allow and update". Hiding the RPC behind such a
control from the Assistant (`agent: false`) is not enough on its own: the
Assistant could otherwise drive the window and press the button.

**The mark.** A control is human-only when it, or an ancestor, carries
`data-human-only`, or when its command/control descriptor declares
`humanOnly: true` (component `command({... humanOnly: true})`; a command
bound to an element marks that element). A dialog asks for it with
`humanOnly: true` in its request; `OsUnifiedDialog` then marks its buttons. A
form holding a human-only control counts as one for `submit`/Enter. The
controller publishes `humanOnly: true` with each such command/control, and the
catalogue lists a human-only app command as hidden ("human-only").

**Who is asking.** The caller is identified by the session's own record of who
is acting, never by the page. `helpers/agent-actor.js` keeps an
`AsyncLocalStorage` actor: `AgentToolRegistry.execute` runs every Assistant
tool call as `"assistant"` (in-process services and nested RPCs inherit it);
stored automations' semantic steps run as `"automation"`; the Assistant's
sandboxed os-cfg is spawned by `AgentOsCfgBroker` with `APPMAGE_ACTOR=assistant`
set outside the sandbox, and os-cfg sends it as the RPC context's `actor`,
which `UiControllerRpc` accepts only to narrow (a caller can claim to be the
Assistant, never to be a person). A developer's own `os-cfg ui` (by hand, or a
dev agent through `just run`) has no actor and keeps working unchanged.

**Where it is refused.** Where the press is dispatched, not in the page's own
handler:

- `UiControllerService.executeSemantic` refuses a non-human actor's operation
  on a command/control the live registration marks human-only, before anything
  is sent (`code: HUMAN_ONLY`, "This needs the person to click it themselves…").
  It sends the actor with every command it does send.
- The page's `UiController` refuses again with that actor: semantic commands
  and controls whose live state is human-only, raw selector steps (`click`,
  `type`, `check`, `select`, `submit`, `key`…) on a marked element, and any
  `eval`, `clickAt` or `contextmenu` step (an arbitrary script or blind
  coordinates could press what no selector names). `runBatch` refuses `eval`
  and `clickAt` from a non-human actor on the server as well.
- The Browser's page commands (`browser.page.click`/`submit`/`consent`) refuse a
  page element marked `data-human-only` (`HUMAN_ONLY`), so our own web pages
  (the portal's approvals) are covered when opened in the Browser, and the
  page read reports `humanOnly: true` for such elements.

**Keeping it complete.** `tests/human-only-controls.test.js` reads every RPC
the catalogue marks `agent: false` and scans client code for calls to them.
An approval RPC (listed in `HUMAN_GATES`) called from a file that marks no
control fails the test; a newly hidden RPC called from client code must be
classified either way (`NOT_A_PERSONS_CONTROL` takes a reason). The check is
per file, so a reviewer still confirms the mark sits on the right control.
Controls that answer an Assistant approval are checked one by one: the card, the
voice pill, a sub-agent's row, and every button of a notification, in the toast
and the notification centre. A client file that answers an approval names its
controls in `APPROVAL_CONTROLS` there, and each must carry the mark.
Dismissing a dialog stays available (it answers "no"), and RPCs the Assistant
may call directly are governed by their own risk and approval, not by this mark.

### Assistant-started terminals and code-running operations (security review 2026-12-07)

**The gap.** `TerminalRpc.createSession`/`writeInput` were `local-write` (from
their verbs), so in Auto mode the Assistant could type any command into a
terminal without asking. A terminal runs `/usr/bin/os-cfg` with no actor, so
from inside it `os-cfg rpc call AccountSyncRpc.approveKeyRequest` or
`os-cfg ui eval` counted as the developer and reached `agent: false` methods and
human-only controls.

**Decision: three layers, the first is the boundary.**

1. **Every code-running operation asks the person, every time.** An RPC or app
   command that runs arbitrary code declares `runsCode: true` (terminal
   create/restore/input, `terminal.input.send`, `machines.terminal.input.send`,
   `MachinesComponentRpc.exec`, `MachinesConsoleRpc.sendKeyvals`/`sendKeyCombo`,
   `SystemRpc.executeCommand`). The generator (`runsCodeProblems`,
   `scripts/lib/agent-catalogue.mjs`) fails unless such an operation is
   `outward`, `destructive` or `privileged` and not `everyday`;
   `ComponentCapabilities` refuses the same at runtime. `PermissionEngine`
   treats `runsCode` as a gate: the person decides (approval card with the exact
   text), never the Auto reviewer, a class default, a timed "allow for 15
   minutes" or a workflow; locked runs are denied. This is the real boundary,
   because whatever the Assistant types into a shell can also unset any
   environment variable or open the session socket itself.
2. **A terminal the Assistant starts says so.** `PtySessionService._spawnSession`
   reads the request's actor (`currentActor()`, set by `AgentToolRegistry`) and
   spawns the PTY with `APPMAGE_ACTOR=assistant` (or `automation`); the session
   record keeps `actor`. Children inherit it; os-cfg sends it as the RPC context's
   `actor`. It catches scripts and honest mistakes in a terminal the person has
   approved commands for.
3. **The session runtime refuses agent-only-closed methods for that mark.**
   `RpcRouter` refuses any `agent: false` method when the request's context
   actor is `assistant`/`automation` (`NOT_FOR_AGENTS`), for every caller on the
   socket. That covers `UiControllerRpc.runBatch` (so `os-cfg ui eval`/`batch`),
   the account and permission approvals, and the rest of the hidden list;
   `UiControllerRpc.executeSemantic` keeps refusing human-only controls for the
   mark (above). The mark only narrows: a request without it is checked as
   before, so a person's own terminal and a dev agent's `just run` are unchanged.

4. **The kernel says who opened the socket** (`user-session-server/src/session/peer.js`).
   Every connection on `transport.sock` is asked for its peer (`SO_PEERCRED`). Only
   the gateway, which runs as its own account, carries pages: such a connection has
   `identity.page: true`. Any other peer is a program. A program that the Assistant or
   an automation started gets that `actor`, also when a command cleared the mark for
   what it runs, because the programs that started it are looked at too.
   - An RPC method that is an answer of the person declares `pageOnly: true`
     (`AiAgentRpc.answerApproval`, `resumeToolApproval`). The router refuses it for
     every program (`PAGE_ONLY`). A notification button that answers the Assistant
     needs the same. A paired phone answers through its own signed channel.
   - The same holds for a choice that lets the Assistant do more without asking: saving,
     deleting or choosing a permission profile, a run mode other than `locked`, a category
     set to `auto`. `pageOnly` may be a function of the inputs, so that a program may still
     make it stricter (`os-cfg agent thread set-mode <thread> locked`). Settings that decide
     what is asked are listed in `UserAiSettingsStore.SETTINGS_THAT_LOOSEN`, all others in
     `SETTINGS_BESIDE_THE_RULES`; one in neither list is refused to programs.
   - With a person's confirmation the Assistant can do everything. A call that needs one
     each time declares `asksPerson` (`core/asks-person.js`): `true`, the os tool's
     command, a function of the inputs, or `{ command, when, says, own }`. A window's
     command declares `asksPerson: true`; the catalogue refuses a command that ends in
     such a method without it.
     - A card goes to a person every time and says exactly what happens to what: `says`
       gives its sentence when the inputs alone don't tell, in the person's language (`t`). No reviewer, no rule, no
       earlier or remembered yes answers it, and it is not approved up front with others.
     - The yes counts for this one call with exactly these inputs
       (`helpers/persons-yes.js`). If the sentence would be another by the time of the
       yes, the person is asked again; if it can't be told, nobody is asked and nothing
       is done.
     - The card ends unanswered after an hour. A workflow waits for it the same way, and
       then its step fails with `UNANSWERED`. In Locked mode nobody is asked: it is
       refused.
     - The router refuses such a call from a program with an actor (`NOT_FOR_AGENTS`,
       naming the os tool's command), from the Assistant without the yes, and from a window
       the Assistant works in (`NEEDS_PERSON`, `helpers/page-driver.js`), unless it belongs
       to a command of that window that the person just said yes to.
       The person's own windows and terminal are not asked.
     - `own: true` marks a change of what the Assistant itself may do. Its card is answered
       only in the Assistant's window, never on a notification, a phone or by voice. It
       isn't shown at all when texts by others are in the conversation, unless the person's
       own message of this turn speaks of it, and never for a workflow. The run mode and
       the permission profile of a conversation belong here, whichever way they change.
     - Claude Code and Codex, when one of them works as the Assistant, ask through a program
       of their own, which can't carry such a yes: they are refused these calls, and the
       person does it in the window or with the built-in Assistant.
     - A service that refuses the Assistant by itself takes the call while that yes is
       carried out, and no other (`refuseAgentWithoutYes`, `helpers/agent-actor.js`).
     - What only a person may read on a page carries `data-secret`: `text`, `html`,
       `inspect` and `wait` give `***` for it.
     - No guide for the Assistant shows an os-cfg line for such a call
       (`check-agent-runtime-docs.mjs`).
   - A method is closed to the Assistant (`agent: false`) for good only as `closed:
     "question"` (the answer to a question put to the person), `"secret"` (a secret's
     value) or `"inner"` (a step of our own pages). For a secret, the Assistant starts the
     action and the person types or reads the value in the system's own dialog; the result
     says only whether it was done.
   - The Assistant's own controls (`core/agent-self-services.js`) are closed to every
     program with an actor, except the few methods behind os-cfg commands that it may
     run (`BEHIND_COMMANDS`). A new method is closed until it is named there.
   - A program counts as an automation for human-only controls.
   - On a development image a program without an actor counts as the person, so that
     test tools can answer approvals.

A same-account program that the person let run outside the sandbox is still a program
of the person. The question before it runs (layer 1) stays the boundary for it.

**The Assistant's own sandboxed shell** cannot reach the session socket: the
sandbox mounts a fresh tmpfs on `/run` (so neither `/run/appmage/sessions` nor
`/run/user/<uid>` exists inside) and unshares the network namespace; its
`os-cfg` is the broker shim. Verified live on a development VM.

Tests: `tests/assistant-terminal-security.test.js` (generator rule; Auto mode
asks under the Developer profile; the real os-cfg run with an Assistant
terminal's environment is refused `approveKeyRequest` and `ui eval`, a person's
is not; a human-only press from that terminal is refused).

### Component-owned desktop scopes

Quick Settings (including audio), Launcher, Notifications/Calendar, Cloud Sync,
System Monitor, Agent and Tasks now own
plain-JavaScript command/state fields on their actual components. They do not
borrow the system overlay's execution engine. They still share its native
controller/surface and preserve existing popup lifetime and transient identity.
The shared component lifecycle registers a distinct `componentInstanceId`, gates
commands until ready, and unregisters only that owner on disposal.

Resolve/lock the controller and generation as usual. Query `app.state.read`
with an explicit state ID; the controller selects that registered state scope,
not the most recently connected component. Repeated matches require exact
component identity. For component-local event journals use that owner's
`componentInstanceId`; an unqualified multi-owner query is ambiguous, not a
merged global journal. Static generation reads canonical helper declarations
and imported literal schemas without running app code or callback bodies.
The system-overlay root also uses component fields, not a manual aggregate
engine/reconnect step. Replacement closes its cached children independently,
removes only owned listeners/timers/frames/observer/regions and disposes its
avatar layer. Late settings/renderer replies cannot revive a retired owner.
Other desktop owners are still being migrated; this is not a claim that all
shell Feature authoring has been removed or that desktop packaging is complete.

### Dock native activation boundary

Existing dock icon cycling, minimize/restore and hover-preview activation carry
the observed native window object, including `id` and `nativeIncarnation`, into
the existing `DesktopWindowRpc.performAction` path. Bare IDs are refused; do not
re-query a recycled ID and silently adopt its new incarnation. Validate exact
inventory identity and dock lifetime before dispatch, pass expectedIncarnation
to the backend, and require actual compositor active/minimized post-state before
returning verified success. A replaced dock/window, ambiguous inventory, failed
dispatch or unobserved effect is a typed failure. This does not change normal
human app/window cycling policy or introduce another application registry.
Context-menu actions and other dock capabilities remain separate qualification
gates; do not describe this boundary as whole-dock qualification.

Dock hover previews render native titles through the existing shared HTML
escaping helper and IDs through its attribute helper. These are
window data, not trusted markup. Escaping must retain the original DOM dataset
identity and title text; double-encoding is not an acceptable substitute.

### Panel window controls

The optional existing Window Controls applet uses its own shared component
executor, not the panel's engine or a separate catalog. `desktop.panel.window.action`
addresses `appletId`, its ephemeral `appletInstanceId`, and the explicitly shown
`windowId` plus `nativeIncarnation`. Actions are the existing close, minimize
and toggle-maximize. The shared panel state exposes these content-free target
fields where the applet is mounted; translated titles are never identifiers.
Human buttons bind to the same command and capture the displayed target.
Native window IDs follow the owning RPC's string schema. Managed component
proxies are matched by applet incarnation and exact DOM element, never raw
`this` equality; hot reload must not silently bind a replacement applet.
Missing native identity disables action rather than reverting to a bare ID.

Execution checks the exact applet and native window before dispatch and forwards
the existing `expectedIncarnation` native guard. Verification separately polls
authoritative compositor state: exact-window absence for close, minimized true,
or the opposite captured maximized flag. Recycled IDs/incarnations or remounted
applets fail stale; duplicate matches fail ambiguous. Native dispatch acceptance
alone is not success. This does not change native window policy or invent routes.
The applet's initial and updated titles are literal text, never injected markup.
That choice follows the [DOM textContent contract](https://developer.mozilla.org/en-US/docs/Web/API/Node/textContent).
Human command bindings may supply an optional `onError(error)` observer through
the existing `ComponentBase.bindCommand` API. It presents a failure only; it
cannot replace execution, verification or turn a rejection into success. Invalid
observers are rejected before binding; observer exceptions/rejections are logged
without creating an unhandled rejection. Existing callers retain their behavior.
The panel applet renders only a bounded typed error code in a pre-mounted text
alert and exposes that code in its content-free live state. Native titles,
backend messages and user data are never copied into that error region. A new
valid attempt clears the previous error. This follows the dynamic text guidance
in the [ARIA alert reference](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Roles/alert_role).
The reusable installed test can mount an owned applet through the production
component factory without altering saved panel customization. This proves its
real WebKit/human/semantic/native-control interface, not marketplace installation
or preset/configuration behavior; those remain separate gates.

Every first-party WebView installs `UiController`. The controller registers with
the per-user Bun session runtime over the existing native event transport and
reports its logical surface, unique instance ID, route, title, document state,
and supported actions. The runtime routes ordered batches to one surface or one
exact instance and returns structured results with per-step timings.

This is OS infrastructure, not a test-only DOM hook. `os-cfg`, integration
tests, accessibility tooling, and agents are clients of the same protocol.
Installed images register first-party controllers and expose exact semantic
discovery/execution to the authenticated per-user RPC role. Selector batches,
`eval`, DOM inspection and ad-hoc script execution remain gated by
`/usr/lib/appmage/development-mode`. A semantic operation uses a registered
stable command/control ID, exact controller incarnation, readiness and
generation; server audit records the target/ID/outcome without operation
values. Existing domain RPCs retain their own authorization and polkit gates.
No unrestricted remote-administration or arbitrary-JS release API follows
from this policy. Richer per-app consent/capability policy remains a separate
design obligation before exposing agent control across trust boundaries.

## Surface identity and readiness

Stable logical names include:

- `install`, `login`, `lock`, and `desktop`;
- `shell:panel`, `shell:dock`, and `shell:system_overlay` for native shell
  WebViews selected by the `overlay` route parameter;
- `app:<route>` for standalone applications, such as `app:settings`.

Each window also has a random instance ID. Use the instance ID when multiple
windows share a logical role. Registration proves that the Bun runtime, native
transport, WebKit document and controller are connected. Operational readiness
is the application's reported `readinessPhase`, not `document.readyState`.
Exact semantic targeting also binds `appId`, window/controller instance and
generation. Multiple matching live instances are ambiguous; a replaced
incarnation is stale. Development-only batches should additionally wait for
their first required selector to become visible before acting.

The greeter owns UID 966 in the development image, while authenticated desktop
surfaces use the logged-in UID (currently 1000). Examples:

```bash
os-cfg ui wait-ready login --uid 966
os-cfg ui batch login-appmage --surface login --uid 966
os-cfg ui wait-ready desktop --uid 1000
os-cfg ui surfaces --uid 1000
os-cfg ui batch desktop-ready --surface desktop --uid 1000
```

Named batches live in `tests/ui/batches/` and are installed into development
images at `/usr/share/appmage/ui-controller/batches/`. Passing a filesystem
path to `os-cfg ui batch` remains supported for ad-hoc actions.

## Actions and observations

Dock context window actions retain the native incarnation observed when the
menu was built. Close All is a finite snapshot, not a fresh app-wide enumeration
at execution: windows opened later are excluded. Component targets retain their
window IDs. Native targets are preflighted for app/ID/incarnation and dispatched
through the existing `DesktopWindowRpc.performAction` guard; missing, replaced
or ambiguous targets fail rather than selecting a replacement. A close request
is not destruction proof: an application may present an unsaved-document prompt.
Agent jobs independently read native state for their required effect, and never
bypass that approval. No new control catalog or force-close path is introduced.

Notifications expose bounded record/action IDs and reply availability in Live
UI, without copying message text, action parameters or recipient identifiers.
The existing `NotificationRpc.invokeAction` / `submitReply` remain the preferred
structured capabilities; human bindings use the same owning RPC path. On failure
the card/draft remains, and successful handlers refresh canonical backend state
rather than assuming every action dismisses a persistent card. Duplicate records
or actions are ambiguous; replacement during an awaited action is stale and
must not dismiss the replacement. An owning service may retire its card on
successful completion. Update details and `UpdateRpc.openSettings`
share `OSUpdateService.openSettings`, launching/reusing the real Settings `updates`
internal view through BUILTIN_APPS/registry. Its launch receipt is not readiness
or domain-effect proof; installed verification checks the exact live view.

Dock Startup Apps uses existing System RPCs. Registry IDs and startup filenames
are bounded basename identities, never paths; validation precedes directory/file
access. Enable publishes with the shared asynchronous atomic writer (replaces
the entry itself, never follows an existing leaf symlink to overwrite its target).
Menu add/remove awaits the mutation and canonical existence readback. Existence
is the current product toggle model, not proof of successful execution at the
next login. Arbitrary authored startup commands remain separate Settings jobs.

Desktop application shortcut membership is an existing Canvas capability exposed
by `desktop.shortcut.app.present.set` and `desktop.shortcuts.state` in the same
DesktopWidgetFeature. Address the current workspace and registry app ID; app
metadata is resolved from BUILTIN_APPS/XDG registry, never supplied as arbitrary
command markup. The dock Add/Remove from Desktop button invokes this executor.
Verification reads owning persisted layout and mounted shortcut membership,
without claiming application launch/readiness. Duplicate visible app IDs are
ambiguous and workspace changes are stale. File shortcuts, groups and drag/drop
have separate coverage; this setter does not imply their qualification.

The controller supports CSS-selector waits and operations for inspection,
clicking by selector or coordinates, hover, scrolling, focus, active-element
state, typing, clearing, selecting, checking, form submission, keyboard
navigation, counting, text/HTML/attribute reads, route navigation, document
snapshots, title, and URL. Waits cover presence, absence, visibility,
enabled/disabled state, focus, text, and attribute values.

Keyboard fallback dispatch supplies modern `key`/`code` plus derived legacy
`keyCode`/`which` for recognized named, function and ASCII physical keys.
This is needed by the [xterm keyboard decoder](https://github.com/xtermjs/xterm.js/blob/master/src/common/input/Keyboard.ts),
which dispatches Enter and control sequences by keyCode. Unicode text is not
assigned a guessed physical code: use the separate typing operation. Synthetic
events remain untrusted; this does not bypass browser permission or user-gesture
gates. Native button activation and existing Tab focus navigation are unchanged.

Inspection returns tag, ID, classes, text, value, checked/disabled/visible/
focused state, all attributes, and the element bounding rectangle. Batch
results include action index, action name, duration, returned value, total
duration, and an explicit error on failure. `os-cfg ui eval` also runs
arbitrary JavaScript (with `document`/`window`/`app` locals) against a
connected surface for troubleshooting, state inspection, and driving flows a
fixed action vocabulary can't easily express -- in heavy live use for
installer UI automation as of 2026-08-25 (see
[[os-cfg-agent-automation]] for the broader agent-automation direction).
`eval` waits 15 s by default and `batch` 30 s; both take `--timeout <ms>` up
to 600000 (10 minutes) for code or steps that wait on the person, such as an
approval. A batch that runs out says so with code `TIMEOUT`.

## Installed apps

An installed (user-built or store) app runs on its own origin
(`<label>.app.localhost`) without the system client bundle, so its window
registers through the app SDK instead: `/app-sdk/app` loads
`/app-sdk/ui-controller`, which opens the gateway's `/runtime` WebSocket on
the app's origin under the app's own identity and speaks the same
`ui-controller:register` / `command` / `result` events. `UiControllerService`
binds such a registration to that identity: the surface is always
`app:<appId>`, window `app-<appId>`, whatever the page claims, and only the
connection a command went to can answer it. It offers the window's
`command(...)` fields as semantic commands (through the app shell's one
executor, which refuses human-only commands to anyone but the person) and the
selector steps (`wait`, `click`, `type`, `key`, `select`, `check`, `submit`,
`text`, `count`, `inspect`, ...). A selector also looks inside open shadow
roots (the app shell renders the window into one), light DOM first, and a
`[data-human-only]` region still covers controls in components inside it.
`eval` is not available there: the app
page's CSP allows no script evaluation. `data-human-only` elements are refused
to an actor as on first-party pages.

## Transport

Controllers emit `ui-controller:register` and `ui-controller:result`; the Bun
runtime emits `ui-controller:command`. Both inbound controller events are
explicitly allowlisted and schema checked by `SessionServer`. The
`UiControllerService` tracks connections and pending requests, while
`UiControllerRpc` exposes surface discovery and batch execution through the
normal length-prefixed session transport used by `os-cfg rpc`.

## Verified development flow

The 2026-06-30 VM validation performed this sequence entirely through the
controller:

1. detect the fresh-boot installer and inspect its DOM;
2. detect the visible password-database error from Developer Setup;
3. rerun Developer Setup after correcting the installer service namespace;
4. verify the persistent provisioning marker and restart;
5. detect the greeter, enter `appmage`, and submit login;
6. detect the authenticated desktop and inspect `#os-window-area`;
7. launch Settings by RPC and detect its independent `app:settings` controller.
