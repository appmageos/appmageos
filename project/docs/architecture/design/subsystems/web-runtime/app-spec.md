---
title: Application Structure and Control Specification
description: The required package, component, documentation and loading contract for maintainable human-and-agent-operable AppMageOS applications.
guide: architecture
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
status: approved
---

# Application structure and control

## Authority and scope

This is the frozen implementation contract for app packages, approved 2026-10-14.
It specifies one architecture, not alternative APIs or a backward-compatibility
layer. Implementation evidence and migration acceptance are tracked separately.
The built-in and desktop-shell package migration is implemented; this does not
claim exhaustive app/release qualification or untrusted third-party hosting.

The work organizes existing applications, simplifies their control authoring and
preserves human behavior and deterministic agent capabilities. It does not rewrite
each app, invent a second executor or qualify previously uncovered operations by
moving files. Full third-party sandbox/installer implementation is a separate gate.

## 1. Complete app ownership

Each application owns one folder under `subsystems/web-runtime/apps/<package>/`.
The root app is a component and belongs inside `components/`, too.

```text
apps/notes/
  app.json
  package.json                      dependencies/tooling when needed
  src/
    client/
      notes-layout.js               small launch layout
      components/
        NotesApp.js                 root app component
        NoteEditor.js               child component
      vendor/                       app-specific libraries/CSS/workers/licenses
    server/                         omitted for frontend-only apps
      rpc/
        NotesRpc.js
      services/
        NotesService.js
  docs/
    index.md                        linked, agent-first human-readable entrypoint
    usage.md
    workflows.md
    development.md
  tests/
  assets/
  systemd/                          only if this app has its own process
```

Start with flat component/RPC/service directories. Add named subfeature folders
only when they represent substantial independent responsibilities. Dialogs may
be grouped under `components/dialogs/`; real stores/computation helpers may be
grouped where justified. No mandatory Domain/Feature/CommandRegistry layer,
AI-only implementation, folder per class or empty directory scaffolding.

Layouts belong to the app. They mount its root component and describe genuine
entry routes. Internal views/panels, tabs and record selections stay application
state, not artificial URL subroutes. Keep current stable app IDs and launch/reuse
semantics. Rendering remains imperative or HTML, using normal shared helpers.

All app-private frontend/backend code, tests, assets, documentation, vendor
resources and unit files live with that app. Shared OS services such as identity,
filesystem, unified contacts and AudioEngine remain outside individual UI apps.
Do not copy or relocate shared services into their first visible consumer.

Built-ins and third-party web-native apps share the package envelope and agent
contract vocabulary, not trust/privileges. Other frontend frameworks may implement
the SDK adapter. XDG/Android/Wine applications remain separate kinds.

### Desktop ownership

`apps/desktop-shell/` uses the same app structure. It owns desktop/login/lock
layouts and its components, organized by real surface responsibility:

```text
src/client/
  desktop-layout.js
  login-layout.js
  lock-layout.js
  components/
    desktop/
    login/
    lock/
    panel/
    applets/
    widgets/
    overlays/
docs/
tests/
assets/
```

This is a source ownership boundary, not one WebView, native window, process or
authentication context. Preserve existing greeter/user separation, input regions,
keyboard policy and native surface identity. The native Rust host stays in
`subsystems/web-runtime/shell/`; its units stay with the native implementation.
Ordinary applications are not imported into the desktop root.

The desktop package identity is `org.appmage.DesktopShell`, kind `shell`, with
the actual `/desktop`, `/login` and `/lock` entrypoints. It is not a launchable
BUILTIN_APPS entry or a new native process. Native panel/overlay query parameters,
surface IDs, keyboard/input-region policy and greeter/user authentication context
remain unchanged. Component contributions expose configured shell children through
the existing package component resolver; package-local module URLs address
internal children. Do not leave alias modules at the old flat source paths.

Genuine platform UI stays shared: ComponentBase/DesktopComponentBase, application
shell/titlebar, OS theme selection, native window/surface helpers, charts, terminal
and resource/voice pickers. Avatar theme/animation catalog data also stays shared
through the optional SDK avatar-data export because Settings consumes it without
loading a renderer. The avatar renderer/model lifecycle and bundled VRM resources
belong to desktop-shell. Use package-relative asset URLs; preserve model IDs and
lazy renderer/vendor loading. Native desktop/window/session/auth brokers remain
shared OS infrastructure, not app-private copies.

The same generated application-package descriptors cover shell entrypoints and
contributions without adding them to the launcher registry. Static shell command/
state discovery traverses those manifest roots, not every shared component folder.
Live surface classification remains authoritative at runtime; a host reference
must not be used to guess a missing runtime surface kind. Shell sync derives its
owned package/entrypoint/contribution sources from that same descriptor and
explicitly admits shared SDK/backend/shell refresh. Retire fixed migration scopes
that name removed flat sources; no manual copying or replacement deployment list.

Desktop commands/states belong to the component that implements the operation,
including cached popup children, not an aggregate parent Feature registry. Use
the same managed component lifecycle and independent component execution scope
as app children. A popup may receive exact transient-target/read-geometry/close
callbacks, but must not borrow its parent's ApplicationContract. Destroying or
replacing a child unregisters only its own commands, controls and state readers.
An `app.state.read` request identifies the state ID (and component incarnation
when ambiguous); it must not silently choose a different child scope. Cached
popup visibility/readiness and transient generation remain explicit state.

Panel, dock and Window Controls follow that same boundary: panel owns its
placement/inventory/toggle state, the mounted dock owns its context operation,
and each controls applet owns its displayed-window action. Panel inventory
projects the child's component incarnation alongside its existing placement ID;
agents resolve that exact child when repeated panels make a command ambiguous.
Applet placement/native window identities still guard dispatch and verification.
Children never borrow the panel executor. No permanent ID embeds an ephemeral
component/controller incarnation.

Standalone OS daemons currently mixed into `apps/` are infrastructure, not UI
applications. Their eventual `services/<daemon>/` grouping keeps source/docs/tests/
`systemd/` with the daemon. Shared libraries use `packages/<library>/` with their
own source/docs/tests. These supporting moves are not prerequisites for the first
app pilot and must not turn this task into a general repository reshuffle.

## 2. Canonical manifest and deterministic discovery

`app.json` is the sole editable package identity/launch manifest. Example:

```json
{
  "schemaVersion": 1,
  "id": "org.example.Notes",
  "kind": "app",
  "name": "Notes",
  "launch": {
    "mode": "component",
    "route": "/notes",
    "layout": "src/client/notes-layout.js",
    "component": {
      "module": "src/client/components/NotesApp.js",
      "export": "NotesApp"
    },
    "policy": "singleton"
  },
  "docs": "docs/index.md",
  "backend": { "mode": "none" },
  "permissions": []
}
```

App manifests also carry declared aliases, MIME types, context keys, dimensions,
package dependencies and contribution entries where applicable. `aliases` are
the English words that find the app in the launcher; `searchWords` holds what
people type in each other language (`{"es": ["impresoras"], …}`), chosen for that
language rather than translated word by word. A first-party app with aliases has
search words in every language of the system. Only genuine
launchable apps have an app launch entry; shell packages and contribution-only
packages use kind `shell` or `extension` and explicit entrypoints.

An app hosted in an existing modal transient surface uses `launch.mode:
"transient"`, `launch.surface` (the existing transient component key) and its
normal component module/export. It has no URL route or layout. Generation
records null route/layout rather than inventing a page. Registry launch opens
that surface through DesktopWindowService with the existing modal, centered,
exclusive-keyboard, toggle/dismiss policy; it does not create a native app window.
Screenshot is this case. Its managed component owns its command/state scope in
the shared overlay controller, not a borrowed desktop registry. Recording
indication/stop remains a desktop-panel capability after the capture UI closes.
Screenshot also owns the lightweight recording session and indicator as normal
`shell:panel` contributions. The panel owns the session's component lifecycle;
that component owns the canonical recording state/refresh/stop fields even when
the optional indicator is absent. The indicator invokes the same session command
wrapper as an agent, without borrowing a parent execution engine. Native capture,
authorization and file verification remain shared OS infrastructure. Closing the
capture popup does not retire an active recording's panel-lifetime controls.
Because its module/child is cached inside the shared host, a transient app update
requires an explicitly admitted shared-host refresh. Do not claim that copying
its source or toggling visibility reloads resident JavaScript.

Backend modes are `none`, `session` and `proxy`. `session` is restricted to
OS-trusted packages; a user-writable manifest cannot authorize it. Backend start
policy is `on-demand` by default or explicitly `session` for justified background
work. Runtime trust comes from installation policy, not a self-asserted JSON flag.

Paths are relative to the owning package, bounded to its root and validated
against symlink/traversal escape. IDs retain exact case; gateway ID validation
must support existing IDs rather than silently lowercase them. Reject duplicates.

Generate the runtime `BUILTIN_APPS` projection, page/component descriptors,
service/RPC module descriptors and agent-contract shards from authoritative
package/component sources. Do not maintain another handwritten registry.
RPC ownership comes from the declared package boundary and explicit shared
ownership metadata, never guessed from a class name.

`just agent-catalogue` must:
- parse source, never execute/import apps to discover metadata;
- recognize imports of the canonical SDK helpers, not arbitrary same-named calls;
- extract literal IDs/descriptions/schemas and source provenance;
- sort deterministically, retain existing digest/drift checks and reject duplicate
  identities or malformed required declarations;
- keep unsupported dynamic expressions explicit as coverage gaps, not guesses;
- avoid embedding callback source, private state, test logs or all docs in JSON.

The installed contract records documentation references and compact summaries.
Agents can retrieve one app/command/state/doc section without loading the entire
OS catalog or starting unopened apps. Live values/readiness are never baked into
static output. Command/RPC → application → static UI → live UI remains the
dependency order, with no public Intent registry.

### Window modes and resident windows

An app can declare `launch.window`:

```json
"window": { "resident": true,
  "modes": { "normal": { "width": 720, "height": 680 },
             "mini": { "width": 360, "height": 250, "position": "top-center", "component": "MiniView" } } }
```

- **Modes.** The platform opens or shows the window in a named mode, with that mode's size,
  laid out before the first paint (`?mode=` on the launch URL, and `data-window-mode` on the
  shell root before mounting). An app mounts other modes' views lazily by overriding
  `mountMode(mode, request)`.
- **Resident.** The window is prewarmed hidden at login and kept: close hides it, `quitApp()`
  closes it, and showing it is a map. Override `onResidentHidden()` and `onResidentShown(mode,
  request)` to pause and resume your own timers, and call `closeWindow()` (not
  `AppMageWindow.control("close")`) for your own Close. Hidden windows count against a budget,
  are evicted under memory pressure, and can be switched off per app in Settings.

Declare resident only for apps that must appear instantly (the Assistant, an incoming call), since
each one costs a WebKit process. The design is in
[mini-mode-and-one-assistant-surface.md §1b](mini-mode-and-one-assistant-surface.md).

### A failure never covers a working window

One operation that was refused or failed is not a broken app. Errors and rejections that nobody handled
reach one listener, `watchUnhandledFailures()` (`core/UnhandledFailures.js`): it logs them, and only a
window that never got ready may be covered by the app's own notice, without the technical text. A menu
entry a person chose, in the app menu or a right-click menu, runs through `runMenuAction()` of
`OsAppShellBase`: when it is refused, the person is told. An app shows the exact reason itself where it
knows it. "Ready" is a flag set once at the end of the first start, not the existence of the app's parts. An
app that runs commands through a helper of its own tells the person with `tellFailure()`, which stays quiet
for what they cancelled. `scripts/check-unhandled-failures.mjs` (build and `just sync`) fails on a client that listens
for the page's errors itself.

### Closing never loses work

Every way to close a window asks through one guard when there is unsaved work: the title button,
Alt+F4, the dock's Close, close all, the app's own Close and the Assistant's close command. Log out,
restart, shut down and an update's restart ask once for all windows. A Save that fails or is cancelled keeps the window and
its content.

The guard is `core/UnsavedWorkGuard.js` on the page and `close_guard.rs` in the shell. Every app
that extends `OsAppShellBase` has it without doing anything. An app only answers these:

| The app provides | Contract |
| --- | --- |
| `unsavedWork()` | Synchronous. `[{ id, title, neverSaved? }]`, one entry per thing that would be lost, `[]` when nothing would. `title` is what the person calls it. If it throws, the window counts as unsaved. |
| `saveUnsavedWork(item)` | `Promise<boolean>`. `true` only when that entry is really stored. `false`, a throw, or an entry that is still in `unsavedWork()` afterwards keeps the window. When it returns `false` it has already told the person why (or they cancelled); when it throws, the guard tells them. |
| `settleUnsavedWork()` | Optional. Saves what needs no question (a change on its way, a draft), before the person is asked. A throw keeps the window, and the guard tells the person. |
| `keepLastChanges({ closing })` | Optional; call `super`. Sends at once what a timer of the app would save a moment later (its open tabs, a size). `destroy()` is too late: nothing waits for it. It never asks, and the window waits at most half a second. `closing` is false before the session ends: once after "Save", when a log out may still be cancelled, and in every window, also one with nothing unsaved, right before a log out, restart or shutdown from the desktop or for an update (all together, half a second). Nothing promises it for one from outside (`systemctl reboot`). The tabs of a document app, `rememberedState` and a terminal's text size are already in it. |
| `unsavedWorkChanged()` | Call it (do not override it) whenever `unsavedWork()` may answer differently. It tells the native window and the session. |
| `onDocumentTabClosed(tab)` | Optional, document apps. Runs when a tab is really going. Release editors and adapters here, never before the question. |

What the person gave up with "Don't Save" stays in `unsavedWork()` until the window is gone. The guard remembers it, so a log
out that saves everything meanwhile doesn't store it. It counts again when the app calls `keepUnsavedWorkAgain()` (an override
calls `super`) and when the page still runs three seconds after the answer: the window stayed. A log out that meets this is
cancelled, never told that everything is saved.

What the guard tells is a dialog, never only a line in the window: that may be minimised or on another workspace. An error's
`forPerson`, a translated sentence, is shown instead of the guard's own words.

The Browser alone also has `confirmContentClose(reason)`: its web pages are asked, because only a page
knows what was typed into it. Its `unsavedWork()` names the tabs somebody typed in, so that a log out,
restart or shut down reaches it.

Document apps (`documentMode: true`) get the first three: unsaved entries are the tabs with
`tab.dirty`, and saving one is `saveTab(tab)`. It shows that tab, waits for `editorReady` (what
`_mountEditor()` returns), and runs the app's own `saveActiveFile()`, the same as Ctrl+S. It counts
as saved only when that did not throw, did not return `false`, `null`, `{ saved: false }` or
`{ cancelled: true }`, **and** `tab.dirty` is `false`. So a document app must:

- keep `tab.dirty` true until the write has succeeded, and set it through `markActiveTabDirty()` or
  call `_renderTabStrip()` after changing it (that reports the change);
- return an honest result from `saveActiveFile()`, and return a promise from `_mountEditor()` when
  mounting is not finished at once;
- not destroy the editor in `closeTab()` before calling `super.closeTab()`: the person may cancel.
  `closeTab()` answers `false` when the tab was kept.

`serializeEditorState()` may be async. Content that is not text is never written, and an editor that
cannot give its content fails the save. `saveFile()` returns `true` or `false`, sets
`lastSaveProblem` to translated words, and keeps edits made during the write unsaved.
`FileManagerRpc.writeFile` replaces a file whole, so a full disk leaves the old file.

A file window shows the app's own `fileFilters` only when it asks for the app's documents; asked for other endings
(a picture to insert) it offers exactly those.
Save As goes through `showFileSelectorDialog("save-file", patterns, { suggestedName, defaultExtension })`.
The picker keeps the name while the person changes folder, adds `defaultExtension` (or the chosen
type's ending) to a name typed without one, and asks before an existing file is replaced, so an app
asks no second question (`askReplace: false` when it asks its own). Finished bytes (a picture, a
drawing, an export) are written with `writeWholeFile()` from `@appmage/app-sdk`: verified on disk,
whole or not at all, in pieces above 8 MB. `askIfChangedOnDisk()` asks before a save replaces a file that
another window or app changed since it was opened. It compares checksums of the whole file, whatever its
size, and asks also when the file can't be checked. While the pieces of a replacing save arrive, the file
service watches the old file by size, time and inode number, and refuses with `FILE_CHANGED` instead of
replacing a newer one.

Pieces (`FileManagerRpc.beginUpload`, above 8 MB) are written only

- in the home folder;
- on a disk that the person plugged in and the system mounted for them (`/run/media/appmage/<uid>/`). The
  open folder decides, not its name: a bind mount, a FUSE or network file system, the system's own disk and
  a link that leads elsewhere are refused;
- to exactly the file that the person chose in the save window, for the app that opened it and for the
  session (`helpers/chosen-files.js`). The desktop service notes it when the window ends with a choice; no
  RPC can add one.

Outside the home folder no folder is created and `keepPartial` is refused. While a save runs, the disk can't
be ejected; when the app vanished, for up to two minutes. A disk pulled out during a save keeps a hidden
`.appmage-upload-….part` file; the old file is still whole.

A crash, a power cut or a killed window asks nothing, so every document app also keeps drafts,
of any size and with or without a file. It reports each change with `markActiveTabDirty(true)`, or with
`keepDraft(tab)` for another tab. In the next pause, at the latest after ten seconds, the tab's
unsaved work is stored on this computer (`core/DocumentDrafts.js`, the page's IndexedDB). The next
window of that app takes over the drafts of windows that are gone, never those of a living one, and
opens them as unsaved tabs; the files are not touched. A draft goes when its tab is saved, closed or
given up with Don't Save. When a draft can't be stored (a full disk), the person is told once per
window, in plain words, to save. An app whose document is more than `tab.content` overrides
`draftParts(tab)` (named texts or byte arrays; a part is written again only when it is another value)
and `applyDraft(tab, parts)`, as Draw and Photos do. An app with a store of its own for unsaved work
sets `crashDrafts: false`; Office is the only one. The list of open tabs (`localStorageKey`) is not a
place for work: it holds unsaved text only while that is small. Unsaved text in a list that no draft
holds (written by 0.3.0, or while the disk was full) is still brought back, also when the window opens
with a file.

Programs running in the window's terminals are asked about by the same guard when the window closes and
would end them, in one question together with the window's unsaved work. The shell finds the terminal
in `this.terminalPanel`; an app that keeps it elsewhere overrides `terminalPanels()`. Without unsaved
work the buttons are Cancel and Close Anyway.

What the guard does:

- One question at a time per window, however many callers wait; all get its answer. The buttons are
  Cancel, Don't Save, and Save (Save As… for a document with no file, Save All for several).
- Only Don't Save gives work up. Cancel, Escape, a dialog that closed or could not open, and any
  other answer keep the window. The Assistant cannot press the buttons (`humanOnly`).
- After saving it looks again: anything still or newly unsaved keeps the window.
- `closeWindow()` is the way for an app to close itself. `AppMageWindow.control("close")` also asks.
  Never `window.close()`.

A dismissal is never a yes, in any dialog: `showDialog("choice", …)` and `appDialogs.show()` answer
only with the value of a pressed button; Escape, a closed, lost or timed-out dialog is the button
with id `cancel` (or `null` without one). Enter presses the button it is on, and a destructive dialog
opens on Cancel.

In the shell, `close_guard.rs` asks the page (`window.__appmageConfirmClose`) before anything of the
window is torn down. A page that does not answer in 3 s and had unsaved work is not closed: the
person is asked in a native dialog, with Keep open as the default. With nothing unsaved it closes
after 1 s. Hidden resident windows and the tray's Quit (`destroy_window`) ask as well.

At a log out, restart or shut down the desktop asks one question about all windows and terminals. When
the person chooses to save, the guard saves each window through `saveUnsavedWork()`; see
[Session end](../../../specs/session-end.md).

Apps built on the SDK's `AppShell` have the same three methods and the same question in the OS's
languages; `beforeClose()` runs last and may return `false` to keep the window. A window that
refuses twice without a question can still be closed from a native dialog. At a log out, restart,
shut down or update the system's own dialog names an installed app's unsaved work (the titles from
`unsavedWork()`), with Cancel, so an installed app can never hold up a restart itself. Call
`unsavedWorkChanged()` whenever the answer changes; an app that does not is not named.

`scripts/check-close-guard.mjs` (build, `just sync`, `test-all`) fails on an app that sets the close
hooks, answers in the guard's place, closes itself another way, or provides one of `unsavedWork()`
and `saveUnsavedWork()` without the other.

### A text file keeps its encoding

Opening and saving a text file changes only what the person changed, whatever its encoding.
`loadFile()` reads through `readTextDocument()`: UTF-8 when the bytes are UTF-8, else UTF-16 (from its
mark or its zero bytes), else Windows-1252, where every byte is a character, so any file comes back
byte for byte (`core/DocumentEncoding.js`). The tab carries `textFormat`, and `saveFile()` writes it
back. A character the encoding cannot hold throws `ENCODING_CANNOT_HOLD` before anything is written: a
person is asked whether to save as UTF-8, an auto-save pauses, and the Assistant gets the code. An app
that writes a document itself uses `documentPayload(tab, content)`.

### Title bar

A single-window, non-tabbed built-in app uses its title bar for its own navigation, search and
status, through one shell standard. The app declares items; the shell
(`app-shell/TitlebarSlots.js`, used by `OsAppShellBase`) lays them out, collapses them and owns
everything about the window. An app that declares nothing keeps today's bar exactly. Tabbed apps
(their tabs are the bar) and native-process windows with a GTK title bar (the installer) are out
of scope.

```js
super({ appId: "org.appmage.AppCenter", title: "App Center", titlebar: (app) => app.titlebarSpec(), ...config });

titlebarSpec() {
  return {
    title: false,                       // or { text: () => ..., crumbs: () => [...], menu: [items] }; texts are translated, { name } is shown as written
    leading: [{ kind: "segmented", command: "appcenter.view.set", param: "view", priority: 95,
      value: () => this.view, options: [{ value: "discover", label: "Discover", icon: "compass" }, ...] }],
    center: { kind: "search", command: "appcenter.search.set", param: "query", placeholder: "Search apps",
      shortcut: "Ctrl+F", value: () => this.query, hidden: () => this.view === "creations" },
    trailing: [
      { kind: "status", command: "appcenter.tasks.list", icon: "download", label: "Installation queue",
        badge: () => this.activeCount() || null, hidden: () => !this.activeCount(), popover: (body, result) => ... },
      { kind: "account", label: "AppMage Account", avatar: () => ({ initials, name, detail }),
        items: [{ command: "appcenter.account.open", label: "Manage account", icon: "person-gear" }] }
    ]
  };
}
// At runtime: this.titlebar.update({ title: { text }, items: { "settings.apply": { hidden: !dirty } } });
```

- **Slots.** `leading` is navigation (back, Chats, a view switch), at most 3 items. `title` is
  plain text, breadcrumbs or `false`; it is never a button and is part of the drag area; actions
  on it go in an optional ⏷ beside it (`title.menu`). `center` holds one search or one segmented
  switch. `trailing` holds page actions, status badges and the account, at most 3 items. With
  `title: false` the shell shows the app's icon and name at the start of the bar, only when they
  fit.
- **Kinds.** `button`, `toggle` (`pressed()`), `search` (`param`, `placeholder`, `shortcut`,
  `minWidth`, `maxWidth`, `debounceMs`), `segmented` (`param`, `options`, `value()`), `menu` and
  `account` (`items`; `avatar()`), and `status` (`badge()`, optional `popover(body, result)`).
  Dynamic fields (`value`, `hidden`, `badge`, `pressed`, `label`, `enabled`, `avatar`, `icon`)
  may be functions; the bar re-reads them whenever the app's contract notifies a state change,
  and on `this.titlebar.sync()` or `update()`.
- **Commands.** Every item, menu row and segment is bound to a command the app already has
  (`command()`, §3); the shell refuses an unknown command id. A click runs it through
  `titlebarCommand(id, input)` (the app's own serialized `runCommand` when it has one), so the UI
  Controller, the Assistant and the catalogue see exactly what a person does. Controls carry
  `data-command` (and `data-value` on segments), so UI batches address them by command id. The one
  exception is a human approval gate such as an administrator unlock: `humanOnly: true` with
  `onActivate`, never a command.
- **Shell-owned.** Window buttons (order and side from the theme), the Mini button, drag, double-
  click to maximize, the right-click window menu, ≡, the phone drawer and back buttons
  (AdaptiveLayout), the ⋯ overflow menu and its Window group, and the resize handles. The empty
  bar and the title are the handle (`WindowHandle.js`, after GtkWindowHandle): a press moves the
  window only once the pointer travels 4 px, so a double-click (400 ms, 5 px) still reaches the
  page and maximizes or restores. Every bar menu opens as a dropdown under its button and stays
  inside the window: it shifts at the edges, flips up when there is more room above and scrolls
  when taller than the room (no bottom sheet).
- **Right-click menus open at the pointer.** An app opens them with `openPointerMenu(event, model)`
  (`OsAppShellBase`), which sends the point inside its own window. The shell knows where the window
  is, the scale, the monitor and the panel, and places the menu; an app never computes a screen
  position (a Wayland window cannot know it).
- **Size and drag.** The bar is 32 px (`--os-ctrl-sm`) on desktop and tablet, or the theme's
  `--os-ux-tb-height` when larger, and 44 px (`--os-ctrl-lg`) on a phone, with 40 px targets.
  Desktop keeps a contiguous drag reserve of at least max(96 px, 10% of the bar). On a phone the
  title is the drag area (at least 64 px), or the spacer is when the app shows no title.
- **Collapse order** while items do not fit: the app's name (with `title: false`) goes first →
  labels go (lowest `priority` first; a segmented
  switch keeps the selected label longest) → search becomes an icon that opens over the whole bar
  → a segmented switch becomes a menu on its current value → items move into ⋯ (lowest priority
  first, bar order kept; `priority >= 90` never moves) → the title shrinks, never below 120 px on
  desktop or 64 px on a phone. While items collapse the title keeps up to a quarter of the bar.
  Narrower than any phone, even `priority >= 90` items move into ⋯ (lowest first) rather than
  overlap. "Fits" is measured, not assumed from a breakpoint: slots and items never shrink below
  their content (only the title, the search field between its `minWidth` and `maxWidth`, and the
  drag space do), and the measure counts gaps, padding and anything spilling out of a slot, so no
  control is ever drawn over another (Settings' search once ran under the
  administrator lock at phone width).
- **Collapsed search.** The icon, Ctrl+F, ⋯'s Search row or the app's type-to-search opens the
  field over the bar, from its start to the window buttons (Close stays reachable), with a close
  button at its start; what it covers is hidden, and focus moves into the field. Escape or the
  close button closes it and returns focus to the icon (or ⋯); leaving it empty (blur) closes it
  too, while a field holding a query stays open. A closed search that still filters keeps a dot
  on its icon, whose name then includes the query. The bar is not re-laid out while the field is
  open; it is laid out once it closes.
- **Phone.** Minimize, maximize and Mini move into a shell-owned Window group at the end of ⋯;
  Close stays visible.
- **Keyboard and accessibility.** Tab order follows the DOM: ≡ → leading → title ⏷ → center →
  trailing → ⋯ → workspace; window buttons stay out of it. F6 moves between the bar
  and the workspace; Ctrl+F opens and focuses the search; Escape closes an open search or popover
  and returns focus to its button. The bar is a `<header>` landmark named after the app; icon-only
  items keep their label as `aria-label` (also inside ⋯); toggles use `aria-pressed`, the switch
  is a `radiogroup` with arrow keys, search is `role="search"`. The title is still announced:
  `document.title` stays the native window title and the workspace is `aria-labelledby` the
  title.
- **Mini mode.** App items are hidden unless an item sets `mini: true`; the drag strip is
  unchanged.
- **Tests.** `system-ui-server/tests/app-titlebar.test.js` lays the bar out in a real browser at
  1200, 800 and 390 px and checks the heights, the drag reserve, the collapse order, ⋯ and the
  keyboard rules; the app's own suite checks that its items are its commands.

Measured on a development VM before the change (App Center): the non-tabbed bar was
26 px (40 px on a phone-sized window), window buttons 3 × 22 px, the App Center header 178 px plus
a 22 px margin (233 px at 800 px wide, 263 px on a phone), the sidebar 220 px, and the first card
began 282 px below the top at 1200 px. Order of adoption: App Center, then Settings (back and
breadcrumb, always-visible search, Apply only when changed, the admin lock as a human-only item),
then the Assistant (Chats toggle, New chat, the conversation title with ⏷; the selector stays in
the composer), then every other single-window built-in app, each reviewed for its own use.

### Launch addresses and launch tickets

Address parameters are for display state only. An intent (run this, send to, set default) is
delivered by the server through a launch ticket.

- **Display parameters** are the names in `client/core/LaunchParameters.js`: which window, which
  page of the app, which conversation. Their values are plain names or paths; the Browser's
  `initialUrl` is a website address, and the tab's own policy decides what it may show.
- **Launch intents** are everything else a launch asks for. `DesktopAppRegistryService.launchApp`
  keeps the intent in memory (`server/desktop/LaunchTickets.js`) and puts only a ticket in the
  address. A ticket works once, for the window it was made for, for five minutes.
- **In the page**, `ApplicationClient` exchanges the ticket before the app starts and then removes
  it from the address. While the session is not answering it asks again for up to a minute; if the
  intent still cannot be had, the window says so and asks the person to open the item again. Components read `this.launchParameter(name)`: the intent first, then the
  display parameter. Reloading a window starts the app without repeating what it was opened to do.
- **From a program**, open a file or start a task with `os-cfg rpc call
  DesktopAppRegistryRpc.launchApp`, never with an address that carries it.

A new display parameter is added to the list with what it says. `scripts/check-shell-bridge.mjs`
fails on client code that reads any other name, and on an image program that writes one.


## 3. Plain-JavaScript component helpers

The public authoring API is:

```js
command(metadata, execute);
state(metadata, read);
```

Use ordinary class fields; no client decorators syntax, Babel or transpilation
requirement. Descriptions and schemas sit beside the actual callback:

```js
class CounterApp extends ComponentBase {
  value = 0;

  setValue = command({
    id: "counter.set",
    description: "Set the counter to an exact value",
    risk: "local-write",
    inputSchema: { type: "integer", minimum: 0, maximum: 100 },
    verify(value) {
      return this.value === value
        && this.output.textContent === String(value);
    }
  }, function (value) {
    this.value = value;
    this.output.textContent = String(value);
    return { value: this.value };
  });

  readState = state({
    id: "counter.state",
    description: "Read the counter"
  }, function () {
    return { value: this.value };
  });

  render() {
    this.output = this.el("output", "", String(this.value));
    return this.stack([
      this.output,
      this.button({
        labelKey: "Reset",
        commandId: "counter.set",
        input: 0
      })
    ]);
  }
}
```

This example specifies required helper behavior; it is not evidence of an
already installed implementation. `command` metadata requires stable `id`,
`description`, `inputSchema`; optional `enabled`, `verify`, `timeoutMs`,
`overlaps`. An app runs one command at a time and answers `COMMAND_BUSY` in
between, also after a command's deadline until its work really ends.
`overlaps: true` takes a command out of that turn-taking: use it for one whose
component settles overlap itself (a setting, the newest camera choice), so that
a command stuck on hardware cannot block the rest of the app.
`sameAction: { "X.y": "why" }` explains why a command is asked about differently
from the RPC method it ends in (see the agent capability catalogue, §3.2b).
`state` requires `id`, `description`; optional `inputSchema` and `subscribe`.
Omitted query schema means a strict empty object. Parameterized readers must
declare their schema. Use normal function callbacks for component-bound `this`.

Helpers attach private metadata to callable functions. ComponentBase discovers
only helper-marked fields after complete construction, during managed initialization,
not in its constructor: derived class fields are initialized after `super()`.
It must not evaluate arbitrary getters or expose every method/property.
See [public class field initialization](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Classes/Public_class_fields).

One shared adapter routes helper calls through the existing execution engine.
Calling `this.setValue(0)` and invoking `counter.set` from an agent take the
same validation/availability/execution/verification path; internal executor
invocation calls the captured raw callback, avoiding recursion. An unregistered/
destroyed wrapper fails explicitly; it cannot bypass validation by direct invocation.
Command calls are asynchronous and return the existing result/verification envelope.

ComponentBase owns automatic registration, component context, subscriptions and
disposal. Apps do not construct registry subclasses, inject execution engines or
manually attach a second contract. There is no manual `attachApplicationContract`
compatibility API. Large apps compose managed children; each child declares capabilities
it owns. Real shared state/computation remains ordinary code, not duplicated
inside an automation-only Domain.

OS components that call `rpc()` extend `DesktopComponentBase` (or
`OsAppShellBase`), which supplies the existing authenticated RPC helper. Generic
`ComponentBase` supplies capability/lifecycle infrastructure, not OS transport.
Use the base's actual config-object constructor. Tests should fake
`appClient.rpcClient.call` when checking this integration, not replace the
component's `rpc` method and inadvertently hide an invalid base class.

An existing real client state store does not need a second model or forced
component inheritance merely for migration. Root/child helpers may observe that
same store and invoke its actual callbacks. Shared RPCs remain the preferred
domain path; do not duplicate all RPC operations as UI commands. Stable menus
retain their existing callbacks and shared menu execution. Declare honest partial
coverage for UI operations not yet given dedicated semantic controls.

Static menu command extraction inspects an object's own literal `id` and
callback, not neighbouring callbacks or callback source semantics. An entry
with `commandId` references that component command; its menu-entry `id` is not
a second callable command. Spread/computed menu data remains runtime-discovered
rather than guessed. Generation never evaluates application modules/callbacks
to derive these menu capabilities.

For imperative child composition, use
`await this.initializeChild(child)` and `await this.releaseChild(child)`.
The shared lifecycle initializes the child's helpers after construction, inherits
the parent's app client/controller, marks readiness only after initialization,
and releases owned children when their parent closes. Children keep independent
semantic scopes/incarnations; their capabilities are not flattened into the
parent's registry. Reject cycles, multiple ownership and foreign app contexts.
Existing component-manager mounts use the same initialization primitive.

Create passive state/queue models before managed helper registration when their
observers are needed by state descriptors. Native/media backends, transports and
side-effectful controllers stay in operational initialization. Do not expose
readiness before that initialization finishes. Helpers may reference a controller
filled in during initialization, but registration/availability must not dereference
an absent controller or create a second subscription after replacement.

The SDK re-exports existing shared utilities where apps legitimately depend on
them (client Logger/path/charts and trusted backend AsyncSqliteDatabase). These
are the same implementations, not copied app-local frameworks. Client helpers
must not fall back to raw console; private backend helpers use the server Logger.

Optional shared UI data uses explicit SDK subpath exports (for example
`@appmage/app-sdk/appearance`), not repository-relative cross-package URLs or
eager exports from the root SDK. Node and browser entries reference the same
existing implementation. `package.json` exports are authoritative: only explicit
`browser` targets beneath `src/client/` are public HTTP entries. The gateway and
session asset server use the same bounded resolver, rejecting undeclared,
server-only, traversal and symlink-escaping targets. An import-map prefix maps
the SDK namespace; it does not authorize unexported files. Scoped sync follows
only the referenced export's Node/browser closure and includes the manifest.
Root imports must not load optional appearance/preset/avatar data. See
[package exports](https://nodejs.org/api/packages.html#subpath-exports) and
[import-map prefixes](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/script/type/importmap).

Not every function is a command. Rendering, hover/layout calculations and
implementation helpers stay normal methods. Backend-only work remains an RPC;
do not wrap every RPC in a redundant UI command. Stateful editing may expose
bulk operations instead of a separate command for every keypress.

### Validation, state and verification

Retain the engine's bounded JSON schemas/results, error handling, availability,
cooperative cancellation/deadlines and execution lease. Default deadline 10s,
maximum 30s; cancellation is not rollback and uncertain writes are not retried
automatically. Expensive RPC/storage work remains async.

`verify(input, result, {signal})` returns boolean or `{passed,evidence}`.
A change that goes on after the command has answered (an administrator is still
asked) adds `pending: true`: the Assistant is then told that it isn't finished,
and a claim that it is done is sent back.
A false verifier yields `VERIFICATION_FAILED`; absent verifier is explicitly
unsupported, not semantic success. Prefer authoritative RPC/readback where
appropriate. Do not infer success from click delivery, echoed inputs or a copied
cached flag when independent state is required.

State readers are synchronous bounded queries; asynchronous/backend queries
remain RPCs or commands. Expose purposeful view/tab/selection/readiness/value
summaries, never entire DOM/component/document dumps. Existing backend/model
events invalidate those states through bounded sequence/incarnation journals.
`subscribe(notify)` returns cleanup. No duplicated AI-only backend event bus,
per-frame serialization, polling of every component or renderer-hot-path work.

## 4. Human UI binding and exact live control

Shared helpers use object descriptors:

```js
this.button({ labelKey: "Reset", commandId: "counter.set", input: 0 });
this.bindCommand(element, {
  commandId: "counter.set",
  event: "change",
  input: ({ element }) => Number(element.value)
});
```

Button/menu/hotkey/form bindings reference the same semantic command ID.
UI input conversion is ordinary code, not generator-inferred semantics.
The shared binding validates mapped input, handles async errors, reflects
availability and removes listeners on destruction. A control that stands for one of
several things (a tab's own Render) adds `enabled: () => …`; the command's own
condition counts too. i18n changes labels/ARIA
names, never semantic IDs. Existing rendering need not be rewritten into markup.

Expose explicit control ID/role/operation/value metadata only where command
bindings cannot describe the necessary interaction. Command IDs are not automatically
permanent DOM control IDs. Raw UI evaluation remains a development diagnostic
unless separately authorized by production policy; it is not a required app contract.

Semantic identity: app, view/panel, tab/record where relevant, command/control ID.
Runtime identity: window, controller, generation, component/placement incarnation,
readiness. ComponentBase supplies owning context through managed composition,
not global DOM lookup or newest-surface selection.

Each shared `app.state.read` adapter advertises the state IDs its own engine
actually owns. The requested state ID can select that scope when unique; an
explicit component incarnation still takes precedence. Multiple owners of the
same requested state remain `AMBIGUOUS_TARGET`, and a removed scope remains
stale. Bounded event journals remain explicitly scoped, not merged implicitly.
Which states an agent may read is in §11.3.3.

Repeated components may declare the same semantic command within different
explicit tab/component instance scopes. Reject duplicate IDs within a scope.
Queries spanning multiple eligible instances yield `AMBIGUOUS_TARGET`; never
flatten registrations or invent unstable ID suffixes. Direct human invocation
already carries its component instance. Removed children unregister only their
own capabilities; new children do not inherit an old incarnation.

Retain `TARGET_NOT_FOUND`, `TARGET_NOT_READY`, `AMBIGUOUS_TARGET` and
`STALE_TARGET`. Resolve once, lock controller/generation and component context
through execution and verification. Reload/reconnect changes generation; never
silently retarget. App readiness means operational initialization, not DOM ready.
The agent-facing CLI/discovery/execution hierarchy does not change.

### A setting is read by something

A switch or field on a settings page changes what the system does. A value that is only stored, or only shown
again, is not offered: the page gets it together with the code that acts on it.
`scripts/check-setting-readers.mjs` (build and `just sync`) fails on a value that Settings writes and that no
code outside Settings, the stores, the schemas and the defaults uses. It works on names, so it can't see a value
that is passed on without effect, or a name that another part uses for something else; the review of a page
looks for the reader itself.

### Human-only controls (2026-12-07)

A control that records the person's own decision (allow, grant, approve,
consent, accept, a code meant for their eyes) is human-only: mark it
`data-human-only` (or the container holding the choice), or declare
`humanOnly: true` on the command or control descriptor, or pass
`humanOnly: true` in a dialog request. The Assistant and stored automations are
refused where the press is dispatched; a developer's own `os-cfg ui` is not.
A control whose RPC is `agent: false` because only the person may answer must
carry the mark; `tests/human-only-controls.test.js` fails otherwise. A
human-only command may not also be `everyday`. See the OS UI Controller,
"Human-only controls".

## 5. Markdown docs for agents, humans and code generation

Each app owns `docs/index.md` and a linked set of Markdown files. The sample
usage/workflows/development names are recommended, not mandatory empty files.
Use relative links and publication frontmatter. Write concise purpose, workflows,
safety, limitations, success meaning and source/development guidance; link to
generated API references rather than repeat schemas/menus/command lists.

There is no separate authored `.agent.json`, JS description module or
`static agent` declaration. The canonical guide serves humans and agents.
Developer docs describe real app behavior, composition and invariants so agents
can modify/generate code without reverse-engineering parallel AI metadata.

Each app is also linked from one short topic in the common agent guide
(`project/docs/ai-agent/`, one topic per area of the OS), which says when to
use the app and its rules and links these guides as `<app id>/<name>`
(`docs show org.appmage.Studio/workflows`). Detail stays here, never in the
topic. An app that holds things a person names (VMs, tasks, videos) adds an
OmniSearch provider with `ownThings` and a `ref: {kind, app, id}` per result,
so the launcher and the Assistant find them by name. See AGENTS.md "Agent docs
and finding things".

Generation validates docs entrypoints/links/frontmatter and emits references/
section indexes. API references derive from code, with provenance and explicit
coverage. Runtime docs access is read-only and supports focused retrieval.
Static schemas may reference literal exported constants from relative modules
inside the owning client package. Resolve those bindings from parsed source,
including aliases, never by importing/executing modules. Arbitrary calls, getters,
out-of-package dependencies and unresolved cycles remain explicit unknowns.
For literal JSON data only, the build-time reader recognizes bounded structural
`Object.keys/values`, array spread/`flat` and scalar `Set` spreads. This permits
one existing sort-key table to drive UI/runtime schema and documentation without
duplicated enums. Shadowed globals, custom callbacks, object-identity Set values
and arbitrary calls remain unknown; no source code or verifier is executed.
Generated facts are documentation; the actual frozen runtime schema validates
requests. Do not duplicate enums into a second AI-only schema file.
Keep tests/review inventories and private qualification evidence out of runtime
guidance. Documentation does not claim a verifier proves more than it checks.

An optional `tests/qualification.json` holds reviewed job/test references and
host/installed test checks, not runtime commands, schemas or application guidance.
Both `just qualify-app` and the coverage auditor derive this path from the owning
package descriptor through one bounded reader. They never JSON-parse Markdown.
Missing plans are explicit pending qualification, not a broken app or an automatic
pass. Runtime discovery stays derivation-first and never embeds this private test
inventory. Source/test/SDK drift, failed/skipped checks and incomplete exact-target
cleanup still invalidate qualification; image evidence also binds the test plan.

A large app can be reviewed in parts: each reviewer writes `tests/qualification/<part>.json`, and
`just join-app-review <appId>` puts them together into `tests/qualification.json`, which is then never
edited by hand (`--check` compares). A part names the files it read with their digests, its jobs and what
stays open; one part also names every expected part, and the review counts only when all are there.

`just draft-app-review <app-id>` adds a job for each ability that has none, with what the code knows:
its words, how it runs, its risk and the tests that name it. Which test proves it and how the result
is read back stay `null` and fail the check until somebody has read the code. It never changes a job,
fingerprint or status that is there already. `--list` shows what is open in every app.

Before live execution, development qualification invokes that same release
prebuild auditor for source review, exact contract references and complete
capability accounting, including inherited shell commands. There is no weaker
development coverage policy: executed-job evidence alone cannot conceal an
unmapped command or incorrect RPC ownership. Release-image binding remains an
additional later gate, not a reason to defer these preflight failures.

Qualification dependency fingerprints inspect actual relative import/re-export
and literal dynamic-import AST nodes using the existing build-time parser.
JSDoc type imports, comments and quoted examples are not executable dependencies.
No module is executed to compute a fingerprint. Missing/invalid/escaping real
source references produce explicit findings and no partial fingerprint; callers
can continue inventorying other apps without promoting the failed one. The
existing bounded closure still applies. See
[Babel's import-expression AST](https://babel.dev/docs/babel-parser).

`just test-app <app-id>` runs an owning package's host suite. `just test-apps`
discovers all built-in app packages from the same manifests and runs their suites
after refreshing RPC artifacts; adding an app never needs a second test-app list.
The owning package's `scripts.test` is authoritative; the tool prepares only
declared local SDK dependencies and private RPC artifacts, then runs that script.
It must be nonempty. Shared backend regressions may be referenced by the owning
test script without copying their implementation or deploying their dependencies.
Host suites, native owned-fixture evidence and hardware/account qualification
remain distinct. A failing suite returns nonzero, never a successful skip.
The common test runner supplies unique temporary XDG config/data/cache/runtime
roots to its child, never real account storage or a rewritten HOME. It cleans
only that owned root on success and failure. Dependency preparation is offline
by default; explicit `just app-deps <app-id> --allow-network` permits fetching
pinned/locked test dependencies with install scripts disabled, not OS packages.

App-local docs are the canonical source. `just agent-catalogue` produces the
namespaced publication inputs needed by the existing website publisher, rewriting
relative links and rejecting drift with `--check`. Those inputs are generated,
never a second handwritten authority; change the app's docs, not the projection.
General OS/architecture docs remain in `project/docs/`. The website publisher
then ingests the publication inputs through its existing pipeline. Generation
alone is not a website rebuild or deployment, and neither is implicitly
authorized by this refactor.

## 6. Vendors, assets and installed locations

App-specific vendor libraries, associated CSS/fonts/workers and license notices
live in `src/client/vendor/` or `assets/`. Use package-relative URLs
(e.g. `new URL("../vendor/worker.js", import.meta.url)`) and load on demand.
Genuinely shared libraries remain explicit shared dependencies; do not copy or
move `marked.js` into one app while another still consumes it. Pin dependencies
and preserve licensing. Discovery never loads vendor libraries.

Built-in packages install under:
```text
/usr/share/appmage/web-runtime/apps/<package>/
```
Shared daemons/libraries use the corresponding `services/` and `packages/`
directories. Native executables remain under their established `/usr/lib/appmage`
locations. Production image code is read-only; development sync can update it.

User-installed code uses:
```text
$XDG_DATA_HOME/appmage/app-packages/<app-id>/<version>/
```
Never confuse it with existing private profile data under
`$XDG_DATA_HOME/appmage/apps/<app-id>/profiles/<profile-id>/`.
Configuration/state/cache/runtime follow the existing
[app filesystem contract](app-filesystem-and-runtime-data-architecture.md)
and [XDG directory roles](https://specifications.freedesktop.org/basedir/latest/).
No user data, credentials or caches inside package code; secrets use the keyring.

The common component loader resolves an entrypoint's root export from the
generated package catalog. Layouts need not repeat its manifest-owned module
path. An explicit package-local module URL remains appropriate for children or
otherwise ambiguous equal exports. Multiple distinct module matches fail
explicitly; never select the most recently loaded package. This lookup loads
only metadata and imports only the requested component, not every application.

Scoped source sync follows package-local component dependencies in
`module: new URL("./relative.js", import.meta.url).href` configuration. For an
existing literal shared component key such as `terminal/TerminalPanel`, it follows
the common loader's `/components/<key>.js` rule when the inline configuration has
no module override/spread. The key is not repeated in a deployment registry.
Shared modules remain shared/admission-controlled, not copied into the app.
Do not turn a repository-relative cross-package path into a public URL: package
asset serving exposes only admitted packages, not the whole system-ui-server.
Dynamic keys/configuration remain explicit unknowns; no callbacks are executed.

Serve only allowlisted frontend assets/docs/generated public contracts, not
entire package roots. Server code/tests/unit templates/dependency internals and
secrets are not public asset trees. Source access for authorized local agents is
distinct from HTTP asset serving. User-installed code is not trusted merely
because its manifest matches the schema.

## 7. Backend loading without a second architecture

An OS host that genuinely needs an app-owned backend uses its existing qualified
service identity (`<appId>::<serviceName>`) through the shared service registry,
not a global compatibility alias or eager app import. Installer availability is
one such read-only host consumer. Its installed-system status is an unavailable
result; plan/mutation methods still refuse and preserve native polkit enforcement.
Availability checks use asynchronous filesystem I/O and do not authorize work.

Discover package-private `src/server/rpc/` and `services/` modules at build/
catalog refresh; generate lightweight module/method descriptors. Developers
do not maintain a separate class/method registration list. Preserve actual RPC
runtime validation/authorization; generated schema expressions are metadata,
not replacements for runtime schemas.

Extend ServiceRegistry/RpcRouter and the gateway:
1. Register descriptors without importing every app backend at boot.
2. Resolve app ownership and authorize the caller before loading its code.
3. On first use, asynchronously import and validate the declared RPC module.
4. Resolve its runtime schema/permission metadata and validate input.
5. Single-flight initialize only required services/dependencies.
6. Invoke with authenticated request context; cache loaded modules/instances.

The package backend descriptor uses `mode` and optional `sharedServices` (literal
shared service names) and `startPolicy` (`on-demand`, the default, or `session`).
Modules/methods are extracted from the package's `src/server/rpc/` and
`src/server/services/` default-exported classes; authors do not list classes or
methods in the manifest. Private RPC decorators use the existing server SDK
`rpcMethod` and runtime schemas. Their permission must be statically known
(literal string or no permission) so authorization happens **before import**;
dynamic permission declarations fail generation, rather than importing to learn
whether the request was allowed.

Generate a separate backend-only projection so launch/discovery in the browser
does not load every backend's method metadata. Both projections derive from the
same package/source records, not another authored registry. Register the backend
projection only from the OS-installed catalog. User-installed manifests cannot
authorize in-process `session` loading; unimplemented proxy hosting fails closed.

Private services resolve local names as `<appId>::<serviceName>`. The app-bound
server facade resolves those first and permits explicitly declared shared
services; it never searches other packages for an unqualified local name. Existing
unique RPC IDs (`Class.method`) are preserved. A duplicate RPC ID is an explicit
registration error, not an override or an invented alias.

Module import and service construction/initialization run in a neutral context,
without the triggering caller's elevation/permissions. RPC construction,
initialization and invocation run in that request's authenticated context. The
loaded decorator permission must match the generated pre-import gate; runtime
schemas remain authoritative. Module/service loads are single-flight, bounded,
backoff-aware and cannot start a second orphaned attempt. On-demand private
services are excluded from deferred prewarming. Explicit session-start private
services use the shared deferred desktop-user startup lifecycle, not the eager
pre-socket phase also used by the greeter, nor another app background scheduler.
Private RPC requests have a server-owned bounded deadline and cooperative abort
signal. A timeout reports an uncertain outcome, never proof that a write did not
happen; its pending lease remains occupied until underlying work settles. Native
ESM imports use canonical module URLs without query-based cache busting. A backend
source update therefore requires an explicitly admitted session refresh.

RPC resolution becomes asynchronous on the cold path. Preserve cycle detection,
bounded initialization, failure backoff and cleanup; do not reimplement them
per app. App-private service identity includes owning package; duplicate names
across packages cannot silently collide. The service resolver scopes local names
to the owner and uses explicitly declared shared dependencies for cross-package
access. Do not expose arbitrary service methods as RPCs.

Initialization must not retain the first caller's privilege context. Requests
retain their own identities. On-demand services are not automatically prewarmed
at session start. Explicit background/session services keep their necessary
subscriptions; dependency startup must avoid missing early events.

Frontend-only apps need no backend process. OS-trusted app-private services may
run lazily within the session runtime; untrusted backends run outside it through
supervised proxy hosting with per-user sockets and app-bound capabilities.
Shared services are never stopped merely because one app closes. Cached imported
modules do not automatically unload; teardown claims distinguish code cache,
service lifetime, subscriptions and native processes.

### Names are imported

Every name that server code uses is imported, declared in the file, or part of the runtime (the
language, Node, Bun). A forgotten import is an error only when its line runs, and a `catch` around the
line hides it: App Center's look-up of the person's home folder failed that way every time, and its
fallback was used instead. `scripts/check-undeclared-names.mjs` fails the build, `just sync` and the
full tests on such a name. A file whose function runs inside a page lists what it takes from there:
`// page-names: document window`.

In client code a wrong name is worse: the module doesn't load, and with it the whole component. The app
SDK has two entries for each path, one for the browser and one for Node (`packages/app-sdk/package.json`),
so a name that only the Node entry had passed every test while the screenshot tool was missing on the
desktop. `scripts/check-client-imports.mjs` therefore compares every import with the modules the browser
gets (the SDK's through the server's own resolver, and modules loaded later with `import("…")` too), and
requires both entries to offer the same names. It runs with the other source rules.

## 8. Applets, widgets and Experience

Applets/widgets are package contributions, not necessarily launchable apps.
Packages may export app windows plus contribution entries. Generate catalogs
from `{kind,id,entry}` declarations; no separate agent catalog.
An auxiliary component hosted by another OS surface is declared as
`{ "kind": "component", "id": "new-tab", "entry": { "module":
"src/client/components/BrowserNewTab.js", "export": "BrowserNewTab" } }`.
The package parser validates bounded source/export/identity and generates the
same component-source/public-URL descriptor used for launch components. It does
not add a fake URL route, app registry row, process or agent registry. The common
component resolver searches launch entries and component contributions together,
rejecting ambiguous exports unless an explicit module is supplied. Browser's
lightweight New Tab bootstrap uses that resolver without starting ApplicationClient
or changing the native browser NetworkSession. Cached shared-host contributions
require explicit shared-host refresh admission when their package is updated;
copying files alone cannot replace the resident module/instance. Other dynamic
children remain package-local, not all individually exported contributions.
An optional `host` is the existing shared surface ID (for example
`shell:system_overlay`), used for deployment refresh admission, not new routing
or permission authority. A lightweight SDK `component` subpath supplies the base
and resolver without eagerly importing the application shell/chart/terminal
exports in lightweight standalone component pages.
Shared hosts defer imports/construction of such app-owned contributions until
first activation. Existing cached-overlay lifetime after activation is retained;
this does not claim that imported ESM modules unload when a popup is hidden.
The host owns placement/configuration/lifecycle; each component owns behavior,
commands/state and docs. Preserve widget ID/workspace and applet panel/placement
identity, including repeated instances. Mount configured contributions only;
unmount their listeners/timers/controls on removal. Preserve efficient clock/
metrics subscriptions, not blanket background freeze.

Desktop widget extraction is a deliberate refactor because current rendering is
canvas-owned; do not force the framework dashboard WidgetBase onto it.
Canvas placement/catalog/layout operations use its normal component fields and
managed readiness, not a separately constructed widget Feature or execution
engine. Static generation recognizes only canonical command/state helper fields;
callback-shaped objects are not a second capability authoring API. Reusable
literal schema values/spreads stay co-located with the component; discovery
does not invoke schema factories to obtain missing information.
Each configured Notes widget is a real managed child owning its renderer,
editing/checklist commands, state reader and DOM bindings. Canvas retains layout,
placement, archive/restore and persistence; both observe the same actual widget
record, not a copied automation model. Bulk widget state projects the mounted
child's ephemeral component incarnation beside stable widget/workspace/selected
note identity, without exposing note content. Repeated Notes retain the same
semantic command IDs in independent scopes; callers resolve and lock the desired
child. Removing/replacing that child revokes its commands and old editor bindings
without retargeting another note. Human edit controls use its own shared executor;
placement callbacks may invoke the host's existing exact command wrapper but
never borrow the host execution engine.
Composition is awaited before a placement-changing operation reports completion.
Canvas coalesces concurrent rerender requests into one serial lifecycle; it must
not mount two child generations or revive a disposed host after asynchronous work.
Human bindings use asynchronous commands just like agents. Tests dispatch the
real event, then wait for independent state and settled execution before sending
the next dependent event; instantaneous synthetic click delivery is not success.
Untrusted contributions require isolated frontend hosting and a narrow broker,
never imports into the privileged shell. Same-origin URL paths alone are not
security boundaries.

Experience uses `experience_overlay` and normal RPC/discovery with exact
session/project/entrypoint/generation identity and Runtime Bridge state/events.
Dynamic Experience projects remain user artifacts, not built-in app packages.
No canvas-selector automation or parallel Action system replaces its bridge.

## 9. Preserved behavior, finite validation and completion

The migration preserves rendering, launch/reuse, routes, i18n/RTL, tabs, menus,
shortcuts, native window behavior, storage/privacy and existing supported
human/agent operations. It removes unnecessary authoring plumbing, not safety
checks or real domain logic. Full third-party resource grants/revocation/isolation
remain enforced requirements before claiming untrusted-app support; folder
organization alone does not implement them.

Prove shared registration/validation/targeting/verification/lifecycle once with
a reusable suite. Per-app tests focus on its changed behavior, actual UI bindings,
owned workflows and backend paths. Reuse existing tests and retain prior evidence;
run affected dependency checks rather than all unrelated apps after every move.
App tests/review plans live in `tests/`, not authored runtime guidance.

Migration acceptance requires:
- one package owning app code/vendors/layout/docs/tests;
- no duplicate/obsolete app-specific command/domain/registry scaffolding;
- human and agent invocation sharing one executor;
- deterministic generated metadata and drift rejection;
- exact target/readiness/negative-path and remount cleanup evidence;
- relevant installed workflow and existing regression checks;
- measured cold/warm load and idle footprint without meaningful regression;
- explicit remaining app/hardware/account gaps, with no invented qualification.

### Live scripts: each job, the whole way

A change to what an app can do comes with its live script in `tests/live/<name>.live.mjs`, named as a
`live` check in the app's `tests/qualification.json`. `just test-apps-live` runs them
([Dev Instance Tooling](../../../specs/dev-instance-tooling.md)). A script uses `LiveApp`
(`scripts/test/live-app.mjs`), which only drives `os-cfg ui` and prints the result that
`just qualify-app` reads. Files (`apps/files/tests/live/everyday.live.mjs`) is the example.
A helper of its own that a script imports from `scripts/test/` ("./<name>.mjs") is brought along.
Online accounts are tried against a server made for one run: `scripts/test/dav-server.mjs` starts a
CalDAV and CardDAV server in a container on the machine under test, reachable from there only, with
no way to send mail. A script never synchronizes an account that was there before; with one
connected, its account cases are "not run".

Each job has four cases:
1. **person**: open the app from the launcher, do the job with clicks, typing and keys.
2. **assistant**: the app command that the Assistant runs for the same job, with the same result.
3. **failure**: a request that must be refused or asked about, and nothing is lost.
4. **reopen**: close the app, open it again, and the work is still there.

- Check the result outside the window: the file on the disk, the record in the store, the setting in
  force, the message that arrived. What the window says is not proof.
- Work only on things the script made, and register a `cleanup` as soon as each exists. Cleaning up
  runs after a failure too.
- **A failure case must do no harm when the protection it tries is missing.** Ask for something harmless that must
  be refused, such as a file that doesn't exist. Never ask a real system to remove a protected folder: that is for
  a host test in a folder made for it.
- The files of a run, and pictures of failures, are in a new private folder that is removed at the end.
- What a machine can't try (a real account, a call, a device) is `notRun` with the reason.
- The older scripts give one answer for a whole job. While one runs, `test-apps-live` writes down its `os-cfg` calls
  (`scripts/test/os-cfg-ran.sh`), and `scripts/lib/live-ran.mjs` reads from them in which of the four ways each job was
  done. What the calls don't show stays unproven.
- The scripts run the Assistant's command directly. Whether it picks that command from a person's
  words is tested by the task corpus and `scripts/test/ordinary-requests.json`.

### When an app is complete

An app is complete when all of this is true. `just app-status` reads it from the files named here and writes
one page per app; there is no second list to keep.

1. **Jobs:** `tests/qualification.json` lists every job, no command or control is without one, and the
   review has no open point (`just qualify-app` finds nothing).
2. **Proven, on three levels** that are never added up. Each counts all jobs, on the code the app has now; not
   run, unknown and older results are not passed, so they lower the share.
   - **Level 1, the app:** a person can do the job, after a failure and after reopening too.
     "A person" means real pointer and key input: live scripts click and type with a mouse and a keyboard the
     kernel knows (`LiveApp.person`, `overlay`, `openFromLauncher`). A step a script does inside the page is
     counted, and such a case is "by script", which is not passed.
   - **Level 2, the commands:** the job works through `os-cfg`, and the Assistant is offered the same command.
     Both come from one definition (the parity test), so it is tried once. A job that only the open app's own
     command can do is marked so.
   - **Level 3, the Assistant:** a plain request gets the job done, with the number tried.
3. **Assistant:** each job has a command or a method the Assistant can use. What stays with a person is in
   `unsupportedJobs` with `closed` and its reason.
4. **Specification:** `docs/development.md` names it in a line of its own:
   ``Specification: `project/docs/architecture/…` ``. The file exists.
5. **Guides:** `docs/` has a guide for people that covers each job, and a topic of the common agent guide
   links it (`docs show <app id>/usage`). The page looks for a job's command or the words of its id. "Not
   found" means that somebody has to read, not that the text is missing.
6. **Website:** `project/docs/user/apps/<app>.md` exists. Whether the published copy is current is checked
   when the docs are published.
7. **Translations:** no text of the app is missing in a language.
8. **Changelog:** the unreleased part has a line that names the app.
9. **Missing features:** none is left in `unsupportedJobs`. One that has to wait has its own task, named there as
   `task`, and still keeps the app from being complete.
10. **Fleet:** which jobs fleet automation can do, with which role, approval and record, is looked at after 0.4,
    and the page says so. It is a column of its own, not a level.
11. **One task:** as long as anything is open, one task of the app has the line `Open points of: <app id>` and
    names every gap by level with the proof that closes it (``- [ ] Level 2: `mute-chat`. Proof: …``). Larger work
    is a task of its own, linked there. The page lists the gaps that task doesn't name.

Open tasks that name the app are listed for reading. They don't decide, because a task can name an app without
being about it.

Calculator proves the small-app path; Contacts proves child composition and
shared service independence; ClockApplet and Notes widget prove shell placements.
Then move apps in bounded batches. A migration pass is not automatically whole-app
release qualification. OS image builds, public deployment and commits still
require explicit authorization. The implementation phases are tracked separately.

### Waiting for a drawn frame

A page that is covered or hidden gets no animation frames. Code that waits until something was drawn uses
`painted()` from `@appmage/app-sdk/component`, which also ends after 200 ms; it never waits for
`requestAnimationFrame` alone. `tests/painted-never-waits-forever.test.js` fails on a page that does.

## 10. Individual-app sync and coordinated migration

Full development sync also derives every trusted package from `app.json` and
includes platform SDK packages. It stages Git-declared working-tree sources,
compiles private RPCs from those sources (never stale ignored siblings), and
materializes only validated relative platform-package links. The staged tree
must be complete before guest copies or runtime refresh. This is the same
package/SDK envelope used by image staging, not a manually maintained app list.

An OS-owned manifest may declare `replaces`, a bounded sorted list of exact
obsolete repository source-file paths from the former system-ui-server layout.
This is reviewed deployment cleanup ownership, not another app registry, runtime
alias or backwards-compatible API. Never guess ownership from callback semantics
or delete a directory/glob. It persists through commits and later dev syncs;
Git directory/rename heuristics are not cleanup authority: adjacent components
may belong to different packages. Remove only exact manifest-declared sources
and their mechanically derived RPC output siblings.
The parser rejects escaping, broad/shared-core, duplicate and malformed paths
before any instance access. Untrusted installed-app manifests are not admitted
to this OS-owned source sync path.
An exact former core Model/State/Controller helper is allowed only when the
same named app-owned module exists canonically under its new `src/client/`;
shared UiController/core foundation modules are not relocation cleanup targets.
An exact former app asset is allowed only when the same relative path exists under
the owning package's `assets/` (including nested avatar VRM resources); absent assets, directories, globs and unrelated
shared styles remain refused. The app layout references its private stylesheet
through a package-relative URL, not a second global asset deployment registry.
Exact former binary vendor files and document fixtures are likewise paired with
same-named files under the owning `src/client/vendor/` and `tests/fixtures/`.
Cleanup must validate the source/owned counterpart, not broaden deletion to all
binary files under the shared tree. Test fixtures are never public HTTP assets.
Production immutable root updates naturally
replace old image source; the record mainly supports mutable dev deployments.

The required instance tooling entrypoint is:

```sh
just sync --instance <instance> --app <app-id> --dry-run
just sync --instance <instance> --app <app-id>
```

For an explicitly coordinated shared component SDK/controller update, use
`--shared-component-api`; dry-run must disclose the shared closure and session
backend/shell refresh. Ordinary app sync refuses changed shared dependencies.
The generated catalog supplies current provenance and app.json-derived ownership;
there is no fallback source-directory ownership inference or second app registry.

Resolve the package through generated descriptors, not new handwritten allowlists.
Dry-run lists exact source/output/dependency paths and required restarts without
guest writes. Copy only the selected app and its affected generated descriptors/
public assets; include or change shared dependencies only under explicitly admitted
shared scope. A changed shared SDK is not silently bundled into an app-only sync.
Unknown IDs or incomplete package support fail before guest mutation.

Preparation validates source and docs, generates contracts, and compiles affected
RPC artifacts if needed. Never sync a package root as a public HTTP asset root.
Perform scoped atomic/recoverable deployment and remove only previously managed
obsolete files for that app; do not delete unrelated or user-owned files.

Frontend-only updates refresh affected app targets without restarting the desktop
or other apps. Backend changes reload only when safe draining/disposal is supported;
otherwise the planned session-runtime restart is explicit and protected by a
whole-instance reservation. A shared backend restart is never disguised as an
isolated-app update. Respect all existing test reservations and active user work.

Multiple workers can own disjoint app source packages and test different instances.
Shared SDK/generator/catalog edits and acceptance remain coordinator-owned.
Staged shared shell manifests admit only those additional package roots during
an explicit shared refresh. Merge their generated package rows and deployed
semantic-owner records without replacing unrelated installed/WIP app contracts
or creating a desktop launcher entry. Removed commands in deployed owners must
not remain advertised after refresh.
Shared refresh also validates and deploys the existing agent-guide manifest and
its topic files, with exact source-to-document destinations. Source pointers use
the app/package roots rather than retired flat component folders. An empty old
directory tree is not valid source evidence. This is the existing documentation
router, not a second application registry or another discovery API.
Host preparation is serialized; source fingerprints are checked before and after
sync/testing. An app test protects its runtime from all disruptive instance changes.
After shared foundation acceptance, delegate bounded app migrations with this
spec, exact package ownership, tests and evidence requirements. CLI discovery
simplification is deferred; it does not block this contract.

## 11. Assistant-built creations, deploy checks and publishing (decided 2026-12-06)

Decided 2026-12-06. Not implemented yet; the build is tracked in phases.

- **Every creation is a project.** Themes, native apps, applets, widgets, experiences and the
  person's own custom apps that the Assistant builds live in Projects, so an agent can do larger
  work in steps and edit it later. Nothing is written straight into place.
- **Fast run check before deploy (always on).** Proves the creation runs: theme tokens load and
  validate, an applet or widget mounts and renders, an experience draws frames, an app starts
  with a valid manifest and its commands register. A failed check deploys nothing and says why.
- **AI review before deploy (setting, default on).** A reviewing model checks the result against
  this specification, the design and theme guidelines and the person's request; findings go back
  to the building agent before deploy.
- **One package, one install path, four trust levels** (decided 2026-12-06). Built-in, Assistant-built,
  store and side-loaded apps share this manifest, package and install path; only the trust differs:
  *system* (in the OS image; backend in the session server as today), *local* (built on this machine by
  the person or the Assistant), *store* (publisher-signed and store-reviewed), *side-loaded* (unsigned;
  stricter defaults and warnings).
- **Backends of non-system apps run as sandboxed processes** (decided). Each is its own systemd user
  service: read-only system, no home access beyond its own data folder and granted folders, no new
  privileges, memory/CPU caps, no network unless granted; started on demand, stopped when idle. It reaches
  the OS only through an app-scoped connection that admits exactly the RPCs its permissions cover. This is
  the proxy hosting of section 7, which fails closed until built. In-process loading of non-system code is
  not allowed: it is not a security boundary.
- **Permissions derive from the command catalogue** (decided). Every RPC already carries a risk class;
  permissions name groups of RPCs, not a second hand-written list: own data folder (always), named folders
  read or read-write, network (none, domains, all), camera, microphone, screen capture, clipboard,
  notifications, contacts, calendar, sending mail and messages, background running and startup, specific
  settings. Shell and administration are never granted to store or side-loaded apps. The same check applies
  to the app's pages and its backend.
- **Grants at first use** (decided). Low-risk permissions are granted at install from a short summary;
  sensitive ones are asked at first use (Allow once / Always), visible and revocable in Settings > Apps. For
  Assistant-built apps the building agent declares them and the person approves them with the deploy. An
  update that adds a permission asks again.
- **Web apps** (decided 2026-12-06): `"kind": "web"` with a pinned https `url`. Installed like any app
  (launcher, dock, windows, search) but its window loads that page with isolated storage, no OS bridge
  and no client SDK injected, navigation kept to the app's scope (its website, docs and other sites open
  in the person's browser; sign-in pages stay so the app gets its session back; manifest fields
  `start_url`, `scope`, `scope_exclude`, `sign_in`, `open_external`, see
  [App scope and navigation](app-scope-and-navigation.md)), the window options of a native app (tray
  icon, close/minimize to the tray, start at login, start minimized; manifest defaults `tray`,
  `closeToTray`, `minimizeToTray`, `startMinimized`, the person's choices in the window menu and
  Settings > Apps, decided 2026-12-08), and
  downloads, camera, microphone and location behind the normal permission prompts. Optional OS features
  (notifications, file picker, clipboard, share target) come only through a narrow, origin-bound message
  bridge and the same permissions; OS RPCs are never exposed to a remote page. It gets the OS window frame
  and the person's light/dark mode, and may opt in to the theme tokens stylesheet; it is exempt from the
  look-and-feel check.
- **Background start is a permission** (decided): backends start on demand and stop when idle; starting at
  login or running in the background is a sensitive permission asked at first use, shown and revocable in
  Settings > Apps.
- **OS look and feel is required** (decided): local and store apps load the app SDK and UI kit (components,
  theme tokens, light/dark, accent, fonts, live theme changes) and reach OS APIs only through the app-scoped
  connection. The run check includes the UI-kit lint (kit tokens, no literal colours or fonts, type scale)
  and the AI review compares light and dark screenshots with the design guidelines; either failing blocks
  the deploy and returns the reasons to the building agent.
- **SDK, events, lifecycle and commands for installed apps** (decided 2026-12-06):
  - *Framework-free.* The front-end SDK is one OS-served script: app-scoped `rpc()`, events and command
    registration; apps may use any framework. Look and feel comes from the theme tokens (CSS variables)
    and the design guidelines; the UI kit components are optional. Backends use the JS package or the
    language-neutral per-app socket protocol.
  - *Events* pushed as they change: light/dark, accent/theme, fonts and text size, language/locale, time
    zone and format, reduced motion/high contrast and other accessibility settings, online/offline,
    battery saver, focus mode/Do Not Disturb, permission granted/revoked.
  - *Lifecycle.* Front end: launch (with deep link or file), shown/focused/hidden/minimized,
    suspended/resumed, before-close (save state), update ready. Backend: start, idle-stop warning, stop,
    migrate-data after an update.
  - *Commands.* Declared in the manifest (name, description, input schema, risk, permission); the handler
    lives in the front end (`appmage.commands.register`) for UI actions or in the backend for windowless
    actions, which the Assistant runs without opening the app, through the app socket and the same gate.
  - *Catalogue performance.* The system catalogue stays as generated at build. An installed app's
    commands come from its manifest and are indexed for that app alone at install and merged into the
    in-memory catalogue and search index (cached), and removed on uninstall; nothing regenerates the
    whole catalogue.
- **Trust boundary for system versus external code** (decided 2026-12-06):
  - *Trust comes from where code is installed, never from what it says.* Built-in apps, applets and
    widgets ship in the read-only system image and are system trust. Everything from the person's data
    folder (local, store, side-loaded, Assistant-made) is external; the installer records its trust and
    refuses a package that claims one.
  - *Built-in apps* keep working unchanged. Each gets its own app identity and a declared list of what it
    uses, granted automatically with no prompts: first with full access (identity only, nothing breaks),
    then narrowed to the RPCs the catalogue shows it calls, so one buggy app cannot reach everything and
    every call is logged per app.
  - *Applets and widgets.* Built-in ones stay native in the panel or desktop page, with no sandbox and
    no overhead. Person- or Assistant-made ones are `ext:<id>` extensions in a sandboxed frame inside the
    same WebView (`sandbox="allow-scripts"`, opaque origin, no token, no bridges, only granted calls):
    a few MB each and no extra process; hidden or rarely updating ones pause between updates. No
    per-extension WebView. The legacy `custom/` applet loader, which runs a file from the home folder
    inside the panel page, is retired: existing files are converted to extensions or
    removed with a notice, so nothing from the home folder ever runs inside a system page.
  - *Experiences* get their own isolated origin, no token, only declared SDK calls (render, input,
    audio, avatar; anything more through permissions), and `experience_eval` is limited to the system
    desktop.
    An Experience works without a network and reaches no other server: the gateway gives every
    answer of that origin a content policy (`experienceContentSecurityPolicy`) that allows this
    origin, `data:` and `blob:` addresses, and nothing else. WebRTC, which a content policy doesn't
    cover, is off in its view, and the system origin doesn't serve the runtime page. Scripts from a `blob:` address, inline
    scripts, `eval` and WebAssembly stay allowed: the runtime loads projects that way, and the
    decoders for models and textures need them. Models from the internet are downloaded by the asset
    engine first and then read from this origin.
  - *The shell* knows which window it loaded from where; only system surfaces get the `desktop` and
    `overlay` bridges, and every bridge action is checked against the sending window. The session token
    is injected into the top frame only.
- **Local pipeline first** (decided): project -> build -> run check -> AI review -> the person's deploy
  approval (with permissions) -> install as *local*. Deploys are atomic and keep the previous version
  (roll back); a failed check deploys nothing. App data lives in a per-app folder that survives updates;
  uninstall asks whether to keep it.
- **AI review on by default, background model** (decided): for everything the Assistant builds, using the
  background model; a setting turns it off. Findings return to the building agent before deploy.
- **Store publishing later** (decided): the package and signing are designed now so "publish this" signs
  the same project with the person's publisher key (AppMageOS One account) and uploads it; the
  store reruns the same run check and review plus its own, lists it, ships updates and keeps a revocation
  list. Built after the account and marketplace decisions.

Background agents that do this work run on a strong model.

### 11.1 As built: phases 1 and 2

- **One capability, `CreationRpc`** (`os-cfg create new|check|review|deploy|rollback|list`), service
  `services/CreationService.js`, checks in `creations/`. `start` makes (or reuses) a managed project
  `<kind>-<id>` whose `creation/` folder holds `creation.json` (`kind`, `id`, `name`, `request` -- the
  person's words, which the review checks against) and the kind's files. The old direct installs
  (`ThemeRpc.installTheme`, `UserExtensionRpc.install`) are gone, with no aliases; App Center's catalogue
  themes still use `ThemeService.installTheme(..., {trusted:true})` internally.
- **Run check** (`creations/CreationChecks.js`): theme -> `ThemeService.validateTheme` plus a preview page
  rendered light and dark for the review; widget/applet -> manifest and markup checks, the UI-kit lint
  (`creations/UiKitLint.js`, the same rules the first-party ratchet tests use), then a headless render in
  light and dark (`creations/CreationRender.js` + `creation-render.py`: WebKitGTK on a private headless
  wayfire display in a transient user unit) that fails on a script error or a blank result. The display
  is `helpers/HeadlessDisplay.js`, shared with Studio through `@appmage/app-sdk/server`: its socket sits
  in a private 0700 directory inside `XDG_RUNTIME_DIR` and clients get an absolute `WAYLAND_DISPLAY`,
  so it never appears as `$XDG_RUNTIME_DIR/wayland-N` where remote-session tooling looks for the
  person's compositor; experience ->
  the entry point parses and is an `ExperienceSDK.EntryPoint`, then a staging copy is opened and must reach
  READY and report rendered frames (`runtime.getFrameStats`); app -> `app.json` valid, a web app's page
  answers, a component app declares commands and passes the lint, and "starts" fails closed until the
  sandboxed runtime exists (phases 3-4). Screenshots land in the project's `artifacts/check/`.
- **Review** (`creations/CreationReview.js`): background model (`creationReview` setting, default
  on), shown the request, the files, the check result and the light/dark screenshots (Gemini chat now
  carries image parts). A blocker returns `REVIEW_FINDINGS` with findings to the agent and deploys
  nothing; a passing review is cached by the creation folder's digest for 30 minutes.
- **Deploy**: check -> review -> install; the person's approval is the permission system's (an explicit
  ask rule for `CreationRpc.deploy/rollback/installApp` in every built-in profile, so Auto mode asks the
  person, not the reviewer). Each deployed version is a copy under `$XDG_DATA_HOME/appmage/creations/
  <kind>-<id>/versions/<n>/`; what was installed before the first deploy is kept as version 0, and
  rolling back the first deploy uninstalls (-1). A failed install leaves the live version and history.
  ClaimCheck's DeployPending now treats `creation.json` as the marker and names `CreationRpc.deploy`.
- **Packages** (`creations/AppPackages.js`): `app.json` with `kind` `app` or `web`; `trust` is refused in
  a package and written by the installer (`local` from deploy, `side-loaded` from
  `CreationRpc.installApp` or the person's own `installUnsigned`, `store` from the store); `permissions` declared from a known list (phase 3 derives it
  from the catalogue); backend `session` mode refused, `startPolicy: "session"` needs the `background`
  permission granted and is refused until the phase-3 prompt exists. Versions under
  `$XDG_DATA_HOME/appmage/apps/<id>/`, data in `$XDG_DATA_HOME/appmage/app-data/<id>/` (kept across
  updates and rollbacks; `uninstallApp` requires `keepData`). Installed web apps join the registry as
  `launchMode: "web"`; a system app id always wins.
- **Web app windows** (`shell/src/web_app.rs`): any `create_window` with a remote http(s) URL gets an
  isolated WebView -- its own persistent NetworkSession in the app's data folder, an empty content manager
  (no token, no `desktop`/`overlay`/`loader`/`appmageWindow`/`appmageFS`), no app-webview settings --
  navigation kept to its origin (other links open in the Browser) and a native frame; `configure_window`
  refuses to load a remote page into a trusted window. The phase-3 origin-bound feature bridge is a
  marked hook in `build_webview`.

### 11.1.1 As built: phase 3 permissions and the gate (2026-12-06)

- **One vocabulary** (`system-ui-server/src/server/permissions/AppPermissions.js`) for RPC tags, package
  manifests (`AppPackages.KNOWN_PERMISSIONS` derives from it), grants and Settings. Each permission
  has a label, a risk class and `prompt` (off until the person allows it, asked at first use) or not
  (granted at install), and a scope: optional for `files.read:<folder>` and
  `files.readwrite:<folder>`, required for `settings.read:<group>`, `settings.write:<group>` and
  `network:<site>`. Tags: `own-data` (always, owning app only), `system-basics` (always),
  files, `file-picker`, `network`, camera, microphone, `screen-capture`, location, clipboard
  read and write, notifications, contacts, calendar, mail, messages, media (read, write, control),
  `apps.launch`, `background`, `startup`, settings, `share.open-unprompted`, `shortcuts.global`, and
  `system-only`, which can never be granted. A manifest's old `clipboard` name means read and write.
- **What an app gets without a question** (TASK-1003): its own data and commands (`own-data`), the
  theme and the online state (`system-basics`), the system file picker, copying to the clipboard and
  notifications under its own name. A permission granted without a question opens no path for data
  to leave and changes no setting. Everything else is off until the person allows it, `network`,
  the media library, what is playing, opening other apps and reading settings included. The list,
  with a reason and the RPC methods behind each entry, is
  `project/agent-contracts/sandbox-reach.policy.json`; a new method under one of these permissions
  fails the build until it is reviewed there.
- **Scopes a manifest must name:** `network` names each site (`network:api.example.org`; one exact
  host, no wildcard, address or port). `settings.read` and `settings.write` name a group an app may
  use (accessibility, appearance, desktop-behavior, display, dock, keyboard, locale, notifications,
  panel, quicksettings, sounds, workspaces); the other groups belong to the system. `settings.read`
  alone still means appearance, locale and accessibility. A new package with a bare `network` or
  `settings.write` is refused with what to write instead; an installed app that has one keeps
  running without it.
- **What no permission covers.** Whatever an app was granted, and also when the person picked the file,
  it cannot read or change a protected place: files with secrets, the content of the OS's own apps (mail,
  chats, contacts, calendar, calls, clipboard history), the Assistant's control files, the
  grants file, other apps' packages and data folders, and what runs by itself (shell start files,
  autostart, user services, launcher entries, `~/.local/bin`). The list is the shared registry
  (`helpers/user-data-paths.js`, `ai/permissions/ProtectedPlaces.js`). The gate checks it before the
  grants, by the path as written and by the real path, and answers `PROTECTED_PLACE`. A folder that
  contains such a place can be listed, but not written, searched or copied as a whole. The app's
  own data folder is always its own.
- **Every `@rpcMethod` names its permission.** `just agent-catalogue` fails on a method with no tag,
  an unknown tag, or a privileged method that is not `system-only`
  (`permissionProblems` in `scripts/lib/agent-catalogue.mjs`). Catalogue RPC entries carry
  `permission`. First tagging (2026-12-06): 988 methods; 814 `system-only`. The rest cover data an
  installed app may be given: contacts, calendar, mail, messages, media, files, clipboard,
  notifications, settings, launching, and its own state.
- **The gate** (`permissions/PermissionGate.js`, one per session process, `permissionGate`):
  `check(identity, method, params?) -> {ok, permission, reason}`. A caller with no trust claim or
  trust `system` (shell, built-in apps, Assistant) passes everything, untagged methods included. An
  installed app (`local`, `store`, `side-loaded`; any other claim fails closed) is refused untagged
  and `system-only` methods before an app-private module loads, and otherwise needs a grant, checked
  against its scope once the parameters are validated. A folder scope covers every path parameter
  (`path`, `sourcePaths`, `targetDirectory`, `under`, ...); a call naming no path is refused. A file
  named in any other call (`ClipboardRpc.write {imagePath}`) needs a files grant covering it.
  `own-data` matches the owning app or an `appId` parameter equal to the caller's. Grants compile
  to a Map per app at install, grant and revoke, so each call is one lookup, and a revoke applies
  to the next call. A permission string that is not a tag (`area:verb`) is still a session
  capability, checked against `identity.permissions` as before (the greeter and job scopes). A method may carry
  both: `capability:` beside its tag (the AI call bridge is `system-only` with `capability:
  "voip.agent.use"`, so the login screen's fixed list is refused as well).
- **First use**: a declared sensitive permission asks through the shell-drawn dialog
  (`PermissionPrompt.js`: `component: "dialog"`, modal lane, origin line "AppMageOS system
  dialog"). It names the only sites, folders or settings the app declared ("Only: ..."). The choices are Don't allow, Allow once and Always allow; Escape, Enter on the default,
  a timeout or a lost host count as Don't allow. One dialog serves concurrent calls for the same
  app and permission. Don't allow is remembered until the session ends. An undeclared permission is
  never asked for. When one declared folder or setting is allowed and the app uses another it
  declared, that one is asked for too. **Allow once** covers one call of an app's window; for the app's
  backend it lasts until the backend stops, and a revoke ends it. While a question about an app is
  open, the time limit of that app's commands stands still.
  `DesktopWindowService.awaitTransientResult` gives server code the end of a
  transient request.
- **Grants store** (`$XDG_DATA_HOME/appmage/app-permissions.json`): `install` grants the low-risk
  permissions and records the rest as asked. `update` drops permissions the new version no longer
  declares, grants added low-risk ones, and asks for added sensitive ones at first use; earlier
  choices stay. File version 2 (TASK-1003): a permission that became ask-first is asked once at
  its next use. Also `grant` (only something the app declared), `revoke` and `remove`.
  Settings > Apps > App Permissions (`AppPermissionsRpc`, system-only) lists the grants and
  revokes or grants them.
- **Install and update screens:** `describePermissions()` gives each permission as `{value, label,
  scope, asks}`; App Center shows what the app asks for first ("It asks you before it can:") and
  what it can do from the start ("Without asking, it can:"), in the person's language.
- **Effective risk** (§11.2 security 5): `effectiveCommandRisk(declared, granted)` returns the
  higher of the command's declared risk and its riskiest granted permission.
- Not yet: app commands carry no explicit tag (the gate checks the RPCs they call). Installing
  must call `permissionGate.install/update/remove`. The identity carries no `trust` until app-scoped
  tokens land; until then every caller is system.

### 11.1.2 As built: phase 4 sandboxed backends, the app socket and windowless commands (2026-12-06)

- **Host** (`app-runtime/AppBackendHost.js`, owned by `services/AppBackendService.js`): an installed
  app with `backend: {"mode":"proxy","entry":"src/server/main.js"}` runs as a transient user unit
  pair `appmage-app-<id>.socket/.service` (`systemd-run --user --socket-property=...`), created on first
  use. systemd starts the backend when the host connects and passes the listening socket (fd 3,
  `$XDG_RUNTIME_DIR/appmage-app-backends/<id>.sock`, mode 0600). The host keeps its connection
  20 s after the last call (and while the backend reports busy work); the backend exits 60 s after its
  last connection; the next call starts it through the socket. A new version or a
  lost socket recreates the units; a changed permission does not. Measured on the VM: cold first answer 165-175 ms,
  warm 2-3 ms, first call after an update 306 ms (budgets 1.5 s / 500 ms); 6-9 MB per idle backend.
- **A backend has no network of its own.** It asks the host to fetch for it, and the host refuses
  this machine's own addresses. Being the same account on loopback is not proof of being the
  person's session: the gateway also requires the session's secret.
- **A sandbox lists what it may reach; everything else is absent.** Adding a path, socket, group or
  device to a sandbox needs an entry with its reason in the sandbox reach policy.
- **Sandbox** (TASK-1002, `app-runtime/AppSandbox.js`, the only code that writes an app's unit; the same for every
  app). The root is an empty read-only file system. In it: the package at `/srv/app`, the backend
  SDK at `/srv/node_modules/@appmage/app-sdk` (so plain `import ... from
  "@appmage/app-sdk/server"` resolves), the system libraries (`/usr/lib`), time zone data, the
  runtime and `/usr/bin/env`, all read-only; the data folder at `/srv/data` (`HOME`); a private
  `/tmp`; null, zero, random and the like in `/dev`. Nothing it writes can be executed. There are no OS
  programs to run (`sh`, `ffmpeg`, `git`): a package brings what it needs, as JavaScript, WebAssembly or a
  binary in the package. It sees only its own processes (`PrivatePIDs=yes`), has no privileges and only
  the system calls ordinary services use. `env -i` starts it with the listed variables, not the
  session's environment. Limits: `MemoryMax=256M`, `TasksMax=64`, low CPU/IO weight;
  `KillMode=control-group` (children are killed with it).
- **Supplementary groups:** a user manager cannot drop the account's groups for a unit, so the rule
  is that no file, socket or device a group could open is in the sandbox.
- **Gate:** `scripts/check-sandbox-reach.mjs` (build, `just sync`, tests) renders the unit for very
  different apps and compares every setting and variable with the reviewed policy
  (`project/agent-contracts/sandbox-reach.policy.json`), in both directions. The policy also lists
  every file that starts a transient unit (`systemd-run`) and every unit and drop-in of the person's
  service manager, each with what it runs, so no other unit can run an app's code unnoticed.
- **An app's window fetches through its backend.** The window has no network of its own: its page
  policy allows only its own origin and the sites the person allowed for this app, it has no WebRTC, and a script cannot load another site into it
  ([App scope](app-scope-and-navigation.md) §3.1). The page calls `appmage.backend.call()`, and the
  backend fetches with `app.fetch()`, asked and checked as below.
- **Network** (TASK-1001, `app-runtime/NetworkScope.js`). The SDK routes `fetch()` and `app.fetch()` over the
  app socket as a `net.fetch` request (`APPMAGE_NETWORK=broker`, set when the manifest names a
  site), and the host fetches for it: only a site the manifest names and the person allowed, looked
  up on every request, so allowing or revoking applies at once without a restart. The first request
  asks, naming every declared site. https only, port 443, the exact host (lower case, punycode, no
  trailing dot; no wildcards or subdomains, the same rule as the page's CSP `connect-src`), no IP
  literals or credentials in the URL, connection headers and `Set-Cookie` dropped, every redirect
  hop checked again (at most 5), a name resolving to loopback/private/link-local/CGNAT/multicast
  refused, 1 MB request and 2 MB answer bodies, 30 s timeout. The connection goes to the exact
  address that was checked (`pinnedFetch`: a fixed `lookup`, with TLS SNI and the certificate
  still checked against the host name).

  Why this design: `IPAddressAllow=`/`IPAddressDeny=` and nftables cgroup matching need BPF or root
  that a user manager's transient unit does not have (systemd-devel, Dec 2022); `PrivateNetwork=yes`
  works in user units (user namespace). A socket-activated CONNECT proxy was rejected: runtimes
  cannot use a Unix-socket proxy for plain `fetch()`, and the host already holds the app's socket
  and identity. Limits: HTTP(S) request/response only (no raw sockets, WebSockets, streaming bodies
  or other ports), and no sites the person types in later: every site is in the manifest.
- **Socket protocol** (`packages/app-sdk/sandbox/protocol.js`, language-neutral): 4-byte big-endian
  length + UTF-8 JSON, `t` = `hello`/`ready`, `call`/`reply`/`cancel`, `request`/`reply` (the app asks
  the OS), `event`, `subscribe`. Results at most 256 KB; calls time out at 30 s (uncertain outcome),
  not counting the time the person is being asked something about the app. `hello` carries the app's id
  and version, nothing about the person.
- **Backend SDK** `@appmage/app-sdk/server` (`packages/app-sdk/sandbox/server.js`, what the sandbox
  mounts; the OS's own trusted in-process `./server` export is a different file): `app.command(name,
  fn)`, `app.on(topic|"lifecycle", fn)` (`start`, `migrate-data {from,to}` after an update, `stop` with
  2 s to save), `app.os.call(method, params)` (through the router as the app's identity, so the gate
  applies), `app.os.notify()` (`notifications`), `app.secrets.get/set/delete/list` (the app's own
  keyring scope, `AppSecrets`), `app.session.busy({label, kind})` -> `release()` (released
  when the backend stops), `app.dataDir`. The topics appearance, locale and accessibility
  are settings groups: a change reaches a running backend that subscribed, while the person allows
  `settings.read:<group>`. To read the current values it calls `OSConfigurationRpc.getSettings`.
- **Front-end SDK** `/app-sdk/app` (`packages/app-sdk/src/client/app.js`): `appmage.rpc()`,
  `appmage.backend.call(command, input)`, `appmage.commands.register(id, fn)`, `appmage.on()` for
  appearance, locale, accessibility, network and lifecycle (launch, shown, hidden, focused,
  suspended, resumed, before-close), and `data-changed`; renews the app-scoped cookie.
- **Live data** (APP-refresh, 2026-12-09; `app-runtime/AppDataChanges.js`): every backend command
  whose declared risk is not `read`, whoever ran it (the window, the Assistant, another surface),
  moves the app's data version on (milliseconds-based, only grows, so a restart never looks older)
  and emits `app-data-changed` to system surfaces. `AppBackendRpc.runCommand` answers the version as
  `dataVersion`. The app origin has `/rpc` and no event channel, so an open window waits on
  `AppBackendRpc.waitForChanges({appId, since})` (`own-data`, `agent: false`, at most 8 s, under the
  gateway's 10 s HTTP idle limit; paused while the page is hidden). The SDK raises `data-changed`
  only for a version newer than the window's own last call, and the app shell (`/app-sdk/app-shell`,
  `registerCapabilities`) answers it with `onDataChanged()` = `load()` + `render()`, coalesced and
  held while the person is typing in a field of the view. Every app on the shell refreshes with no
  code of its own. Tests: `tests/app-data-changes.test.js`.
- **Commands** (`app-runtime/AppCommands.js`): declared in `app.json` (`id`, `title`, `description`,
  `intents`, `input` JSON-schema subset, `risk` read|local-write|destructive|outward, `handler`
  backend|frontend), checked at install. Input is validated before the app sees it. Effective risk
  is at least the highest risk of every permission the app declared or holds. `InstalledApps`
  builds a per-app overlay from manifests at install/update/rollback/uninstall (and a 30 s TTL),
  merged into the in-memory `AgentCatalogue` (`mergeInstalled`): no system catalogue regeneration;
  an installed app never replaces a system entry or app id and can't take a system app's name;
  its text is stripped of control characters, bounded and labelled untrusted. `do app:<id>:<cmd>`
  on a windowless command becomes `AppBackendRpc.runCommand` (approved at the command's effective
  risk; the result carries an `untrusted` note). Front-end commands still need the window path
  (UI controller for external app pages, phase 3).
- **Uninstall** (`AppBackendService.appRemoved`, called by `CreationService.uninstallApp`): units,
  socket and run state removed; session activities released; grants removed from the gate; the
  keyring scope cleared unless the person kept the data; catalogue entries gone. Verified live.
- Tests: `tests/app-backend-host.test.js` (runs the real SDK over the real protocol).

### 11.1.3 As built: per-app origins, app tokens, bridges, pools, Experience origin (2026-12-06)

Closes security 1, 3 (front end) and 6 in 11.2 and audit F1, F2, F3 and F8; security 2 as changed on 2026-12-26 (see Pools).

- **Origin per installed app**: `http://<label>.app.localhost:7070`, where the label is 26 base32
  characters of SHA-256 of the lowercased app id (`gateway/AppOrigins.js`). Chosen over a custom URI
  scheme per app because `*.localhost` always resolves to loopback (systemd-resolved, checked on the
  VM), WebKit treats it as a secure context (checked live: `isSecureContext` is true), every host is
  its own origin for storage and host-only cookies, and the gateway's HTTP/WebSocket stack works
  unchanged. WebKit keeps no cookies and has no WebSocket or service workers on custom schemes, and
  the shell would have to serve every file itself. Ids starting `org.appmage.` or `com.appmage.` are
  never served or given tokens.
- **App token**: the desktop asks `POST /api/session/app-token {appId}` with its system session.
  The gateway reads trust and grants from the install record (`appmage/apps/<id>/state.json`), never
  from the request, and signs `{uid, appId, sessionId, aud: "app", trust}`. An app token always
  carries `local`, `store` or `side-loaded`: minting or verifying one without that fails. It lasts 15
  minutes. The shell sets it as an HttpOnly, SameSite=Strict, host-only cookie on the app's host
  before the page loads. The page renews it at its own `/api/session/refresh`, and the token never
  reaches script. App hosts accept only an app cookie bound to their own label. A system token, a
  bearer header and another app's tossed cookie are all refused. The system origin refuses app tokens.
  The session server receives `x-appmage-trust` (and `trust` in the WebSocket preface); the gate
  decides RPCs from it. The wildcard `permissions` are empty for apps. Because all apps share the
  `app.localhost` suffix, every state-changing request and WebSocket on an app host must carry
  exactly that host's Origin.
- **What an app host serves**: the package's `src/client/` and `assets/`, `/app-sdk/`, and a start page
  (`src/client/index.html`, or a generated page importing the manifest's launch module). It never
  serves the backend, `app.json`, system pages, files, Experience or chat routes. Responses carry a
  CSP (`default-src 'none'; script-src 'self'; connect-src 'self' ws://<host>` plus the
  `network:<domain>` grants as https/wss; `frame-ancestors 'none'`), `X-Frame-Options: DENY`,
  `nosniff` and `no-referrer`. There is deliberately no COOP: it isolates browsing context groups,
  and the windows of one app depend on them being shared.
- **Shell** (`shell/src/external_app.rs`):
  - **What an app window gets**: an installed app's window gets no token and no `desktop`,
    `overlay` or `loader` bridge. It has `appmageWindow`, `appmageDialog`, and `appmageFS` with no
    folders of its own, whatever id it claims.
  - **Permissions and navigation**: camera, microphone, location and notifications follow its
    grants. Navigation is locked to its origin.
  - **Frame**: a native header names the app and its trust (`Made on this computer`,
    `From the App Store`, `Side-loaded · not reviewed`). For web apps it names the domain.
  - **Bridge checks**: `ACTIONS` in `shell/src/bridge_policy.rs` says for every action of the
    `desktop` channel who may send it and whether it names a window; an action without a line does
    nothing. Only the desktop and the shell's own surfaces make windows, because that message says
    which app the window belongs to, and so which files its page may open. An app's window changes or
    closes only itself. A window's address is a page of the system, of an installed app, of the
    Experience or of a site: never a file, inline text or a script.
  - **Who reaches a channel**: WebKit gives a script message handler to every frame of the script
    world it is registered in, and does not say who sent a message. So the handlers live in a private
    world, and a small relay passes on only what the window's top document says, while that document
    has one of the origins the window was made for (`shell/src/native_bridge.rs`). For the page it
    still looks like `window.webkit.messageHandlers.<name>.postMessage()`. A widget, a preview or a
    mail in a frame finds nothing there.
  - **Where a system window goes**: only to pages of the system. A link, script or redirect to another
    site opens in the Browser and the window stays where it was.
- **Experiences** load from `http://experience.localhost:7070`, a different site from the system
  origin, so they can't read its storage or cookie.
  - **What it serves**: that host serves only the runtime, libraries, the asset cache and the
    person's projects, read-only.
  - **Who gets projects**: projects go only to requests from the Experience page itself (Fetch
    Metadata same-origin, or a same-origin Referer). The person is identified by the kernel uid of
    the caller, as for token minting.
  - **Guard**: the shell refuses any other URL for `experience_overlay`.
  - **Permissions**: an Experience asks the person for the camera, the microphone, the location, the screen and the
    like, as a website does (`site_permissions.rs`). It may hold the pointer without asking; Escape lets it go.
- **A listener answers only for its own names** (`shared/own-host.js`): a request that names another host gets
  nothing, in the gateway and in every other local HTTP listener. No file of the gateway may be read by another origin.
- **Pools (security 2)**: external pages (local, store and web apps) use their own
  `WebContext` and one `NetworkSession` with third-party cookies blocked. Side-loaded apps get a
  second session. Web apps share that session instead of one each. Each app has a
  web process of its own: one app that stops, is reloaded or closed leaves the others alone, and no
  app's page shares memory with another's. Only the windows of one app are related views and share
  its process (`pool_webview`). A view made with a related view is registered with
  `supervisor::share_process`, so that the process ends with the last of them, and reloading a frozen
  window loads the pages of every window in that process again. Process swapping is off in pool
  settings, because every `*.localhost` host is a site of its own and a second window would move out.

  The price, measured on a development VM (PSS of all page processes, small apps): about 150 MB per
  open app. In one shared process each further app took about 50 MB.
- **Files (decided 2026-12-06: picker + folder grants)**: an installed app reaches files
  only through `appmage.files` in the SDK (`pick`, `read`, `write`, `list`, `dataFolder`). Each
  call is a `FileManagerRpc` call, and the permission gate checks every one. The gate allows three
  things:
  - **What the person picks**: `FileManagerRpc.pickFiles` (permission `file-picker`, granted at
    install) opens the system picker on the trusted overlay from the server. The picker names the
    app and says what it may do with the pick. The app gets exactly the picked files or folder.
    That lasts for the session, or is kept with the app's grants when the person ticks
    "Remember for <app>" (`PermissionGate.allowPicked`). An open pick is read-only, unless the app
    asked for `writable` (the picker then says so); a save location is writable.
  - **Granted folders**: `files.read:<folder>` / `files.readwrite:<folder>` declared in app.json,
    asked at first use (Don't allow / Allow once / Always allow).
  - **Its own data folder**: `<data home>/appmage/app-data/<id>/` (the folder AppPackages creates),
    always, with no prompt (`FileManagerRpc.getAppDataFolder`, own-data).

  Everything else is refused. The gate checks each call twice: once on the paths as given and
  once on their real paths, so a link inside a granted or picked folder can't lead out of it
  (`LINK_LEAVES_GRANT`). A relative path is refused (`PATH_NOT_ABSOLUTE`). Settings > App
  Permissions lists each picked file with Remove (`AppPermissionsRpc.forgetFile`); a removal or a
  revoke applies to the app's next call. Uninstalling forgets the picks.

  External windows get no native filesystem bridge, because it can't consult the gate.
  Built-in apps keep the native `AppMageFS` bridge with their fixed roots (`file_access.rs`).
  That bridge never worked before: the reply handler was registered with world name `""`, which
  WebKit treats as a separate named world, not the page's world. So
  `window.webkit.messageHandlers.appmageFS` was missing and every call failed with "Native
  filesystem bridge unavailable". It is now registered like every other channel, in the shell's own
  world with a relay that also carries the answer back (`native_bridge::register_with_reply`).

  The same live run found an HTTP RPC fault: a call that waits for the person longer than the
  session's 25 s heartbeat returned the heartbeat's ping frame instead of its result. HTTP `/rpc`
  now answers with the frame that carries its own request id (`SessionServer`).


### 11.2 Review: gaps to close before external code runs (2026-12-06)

A review of this section for performance, security and usability. It applies to everything built on
AppMageOS: apps, web apps, widgets, applets, themes and experiences. Items are requirements, tracked
with the build above.

**Security**

1. *Per-app origin and token, stated here.* Each installed app's pages load from their own origin
   (one per app id), with an app-scoped, audience-bound, short-lived token in an HttpOnly cookie that
   names the app id and trust; the gateway turns it into the identity the gate checks (audit F1/F2).
2. *A process per app, website data by trust group.* System surfaces and built-in apps keep their pool; all
   external apps (local, store, web) share one separate session, and side-loaded apps get one more, only while
   one is open. Each app's windows have a web process of their own (changed on 2026-12-26: with one process for
   all, an app that stopped or closed stopped the others). Apps are also kept apart by their per-app origins
   (storage, cookies and scripts are per origin), the permissions and the gate. Web apps share one website-data
   session (per-site storage is already separate; third-party cookies blocked), not one session each. The
   cost per open app is in 11.1.3, Pools.
3. *The front end obeys the network permission too.* A strict CSP per app page (`script-src` self and
   the SDK only, no remote scripts; `connect-src` only the domains its network permission grants),
   otherwise a page can send data it read through RPC to any site. The backend's network rule alone is
   not enough.
4. *External text is untrusted input to the Assistant.* App names, command descriptions, command
   results, notifications, search results and share content from external apps reach the model. They
   are labelled as untrusted data in the prompt, length-limited and sanitised; they cannot claim a
   system app's name or icon; nothing in them can grant a permission or approve an action.
5. *Declared risk is not trusted.* An external app's command's effective risk is at least the highest
   risk of the permissions the app holds (an app with network and contacts cannot declare a command
   "read"); the Assistant's approval rules use the effective risk.
6. *Trusted UI.* System prompts (permissions, passwords, polkit, share sheet, payments) are drawn by the
   shell with a mark apps cannot draw; every app window frame shows the app's name and trust; full
   screen needs a permission and always shows how to leave; apps cannot draw over other apps.
7. *Input and clipboard.* Clipboard read, global shortcuts and receiving input while unfocused are
   permissions; no app reads keys typed into another app.
8. *Entry points are attack surface.* Deep links, `appmage://` handlers, share targets, file opens and
   commands called by other apps or the Assistant validate their input against the declared schema
   before the app sees it.
9. *Per-app secrets.* Apps keep their own secrets (tokens, API keys) in a per-app keyring scope; they
   never see the wallet or another app's secrets.
10. *The AI review is not a security boundary.* It judges quality and intent; security rests on the
    sandbox, the permissions and the gate. The review treats file contents as data (comments addressed to
    the reviewer change nothing).
11. *Supply chain.* No remote code at runtime (all scripts in the package); the review lists bundled
    dependencies; builds are reproducible.
12. *Uninstall removes everything the app registered:* grants, catalogue and search entries, scheduled
    jobs, watches, notifications, autostart, share targets, shortcuts, session-end activities, its
    keyring scope, its OmniSearch provider; data kept only if the person chose to.

**Performance**

1. *Backend cold start* (systemd unit plus runtime) must not slow the Assistant: socket activation, a
   short keep-warm after use, and a budget (windowless command first answer under 500 ms warm, 1.5 s cold)
   in the performance checks.
2. *Memory.* Each app window is a web process; hidden and resident app windows follow the memory-pressure
   policy: throttle timers when hidden, suspend, then discard with state saved (lifecycle
   events). Front-end processes are placed in the app's resource limits where WebKit allows, otherwise
   throttled.
3. *The gate is O(1):* permissions compile to an RPC allow-set at grant time; no per-call derivation.
4. *Events only reach running apps that subscribed.* No fan-out to every installed app.
5. *Hundreds of apps:* manifests and command indexes load lazily, the merged catalogue and search index
   are cached on disk, package images mount on launch and unmount when idle.
6. *Checks are incremental* in dev mode (lint on save); the headless render and the AI review run at
   deploy only, and the review sees the diff since the last reviewed version.

**Usability**

1. *Permission prompts* use OS wording (what the app will be able to do), not the app's own text; the
   app may add a reason shown as the app's words; related permissions are asked together; Allow once is
   always offered.
2. *Accessibility and language are part of the run check:* labels, contrast, keyboard navigation and
   focus (accessibility audit), and the SDK gives apps the OS language and a translation helper.
3. *Settings > Apps* shows for each app: source and trust, version, size, permissions (with revoke),
   data size (with clear or export), background activity, updates and rollback, and "open the project"
   for local creations.
4. *SDK compatibility.* The SDK is versioned; manifests declare the SDK version and minimum OS
   version; an OS update keeps older SDK versions working for a stated deprecation period. Without this
   OS updates break apps.
5. *Developer experience:* dev mode, templates for each kind, a local test harness with a
   mocked OS, gate refusals shown in the dev panel with the missing permission, and the same docs for
   people and the Assistant.
6. *Data:* per-app data is in backups, can be exported and imported, and is removed or kept on uninstall
   as the person chooses.

**Web apps**

1. *Identity shown, phishing resisted.* The frame always shows the site's domain; a store listing for a
   web app requires proof of control of that domain; a web app cannot use a name or icon of a system app
   or a known brand it does not own.
2. *Sign-in flows.* A strict origin lock breaks OAuth; the manifest declares its scope plus allowed
   sign-in origins, which open in an in-app popup that shows the URL; anything else opens in the Browser.
3. *Standard web features mapped to the OS*, each behind the normal permission: Web Notifications to
   OS notifications, downloads and file pickers through the OS, Web Share and Web Share Target to the
   share sheet, the Badging API to dock badges, Media Session to the media controls, wallet autofill
   bound to the site's origin.
4. *Install from the Browser.* "Install this site" reads the site's W3C web app manifest (name, icons,
   scope, start URL, share target) and creates the same `kind: "web"` package.
5. *Content is not reviewed.* The site can change at any time; the store reviews only the manifest and
   domain, and the app's page says it shows content from that domain.
6. *Never a TLS bypass* in a web app window; certificate errors stop the page.
7. *Memory:* web apps share the external website-data session, and each has a process of its own (security 2); hidden ones are suspended like other apps.
8. *The Assistant* operates a web app only through the Browser page-control engine with the same
   approvals (co-browsing), never through OS commands the site declares.

### 11.3 Every app command names its risk (2026-12-07)

An app command says what the Assistant needs before it runs it, as every RPC method names its
permission. The field is `risk`, the same classes as the catalogue:

| risk | meaning | the Assistant |
|---|---|---|
| `read` | changes nothing | runs it |
| `local-write` | a local, reversible change | per the thread's policy and profile (Auto: the reviewer); `everyday: true` runs it |
| `outward` | leaves the machine: sends, posts, calls, publishes | always asks (Auto: the reviewer, told it is outward) |
| `destructive` | hard to undo | always asks |
| `privileged` | needs administrator rights (first-party only) | asks for the password |

- **First-party components:** `command({ id, description, risk, ... })`. `just agent-catalogue`
  (and `--check`) fails on a command without it, or with an unknown value, or with `everyday: true`
  and anything but `local-write`. The declared class raises the class the command's name suggests
  and never lowers it ("transfer" reads as outward even when declared local-write), so a wrong
  label can only make the Assistant ask more. `ComponentCapabilities` accepts the same values.
- **What only changes the view is `everyday`:** switch a tab, view, sort order, filter, zoom or panel, move
  the selection, search in the window, refresh, go back, pause what plays. A person who asked for it sees it
  at once and undoes it the same way, so a question first is only in the way. Not `everyday`: what is kept in
  a document or file, touches an account, a device, a secret or sound recording, opens another site or
  program, or closes something with work in it.
- **Third-party manifests:** `commands[].risk` is required by the package check (`AppCommands.checkCommands`);
  a `command({...})` field in a creation's own source without `risk` fails the creation check. At
  run time the effective class is at least the highest risk among the app's permissions (§11.2
  security 5), and an unknown or missing class counts as `destructive`.
- **The Assistant:** `os_semantic_ui` commands take their class from the catalogue entry. A command
  the catalogue doesn't know, on an app that isn't a built-in one, counts as `outward`; windowless
  `AppBackendRpc.runCommand` calls already did.
- 2026-12-07: all 392 first-party commands (329 app, 63 shell) were tagged with the class the
  catalogue already gave them; five whose names under-stated them were raised by hand
  (contacts.contact.merge and task-manager.process.stop to destructive, calendar.sync.now and
  contacts.sync.now to outward, scanner.document.scan to local-write).

### 11.3.1 Every input that names a file or an address says so (2026-12-22)

An RPC method or app command declares each input that holds a file, a folder or a web address, next
to its schema:

```js
@rpcMethod({
  paths: { archivePath: "write", "paths[]": "read-tree" },
  destinations: { url: "fetch" },
  schema: z.object({ … }),
})
```

- **Keys** name the input, at any depth: `filePath`, `paths[]`, `attachments[].path`, `source.isoPath`.
- **`paths` values:** `read`, `write`, `read-tree` and `write-tree` (the call covers everything below the
  folder: copy, compress, delete), `write-into` (it makes entries in the folder whose names are only known while it
  runs, such as an archive's), or `none` when the name only reads like a path.
- **What depends on another input** is one addition after the value: `"read-tree, write-tree if isMove"` (a move takes
  its sources away), `"write, named sourcePaths[]"` (the folder gets entries with those names),
  `"write, own names"` (the system names them), `"write-tree, renamed newName"`, `"read, write-into its folder unless targetDirectory"`, and `"write, from trash"`
  (an entry goes back to where its note says). The full name of what is made is checked, not only its folder.
  `just agent-catalogue` fails on a folder that is written into without one, and on a list of files next to a
  `move`, `isMove` or `cut` input that doesn't say what a move does to them.
- **`destinations` values:** `fetch` when the OS or an app opens the address, `none` when it is only stored or
  shown (a note, an event's description, the clipboard).
- `just agent-catalogue` copies them into the catalogue, and fails (`--check` too) on an input that
  reads like a file or address and is not declared, on a declaration that names no input, and on an open
  input (`z.any()`, `z.record()`) of any operation until `destinations` says which address in it is opened,
  or `none`; with a files, mail or messages permission it says `paths` too. `none` for an input covers
  everything inside it.
- An address in an input nothing was said about is judged as one that is opened.
- **The risk class is that of the operation that finally runs**, on every route: a direct RPC call, an
  `os-cfg` line (`rpc call` too, however its parameters are given), an app command, a program in the sandbox.
  An operation that passes another one on (`UiControllerRpc.executeSemantic`, `OmniSearchRpc.executeAction`, a
  shortcut or session action) is listed in `WRAPPERS` of `ai/permissions/RealOperation.js` and judged as the one
  inside; one that starts a program named in its input (`command`, `exec`, `argv`, `script`) runs code.
  An app command whose target names no app (only a live page, or a desktop surface that shows a part of an app) is
  judged as the strictest command of that name.
  `tests/real-operation-class.test.js` fails on a wrapper it does not know.
- **A change that is also sent to other people is outward**, whatever its declared class: a call whose input names
  people to invite (`attendees`, `invitees`, `guests`, `recipients`, at any depth, or in a calendar file), and a
  change of an event that has guests. A calendar kept on this computer sends nothing. An online account's provider
  states in `guestNotices` which `notifyAttendees` choices it follows and whether guests still get the event without
  a mail; "none" is not sending only when they don't. `ai/permissions/Sends.js` decides it; `tests/sends-to-people.test.js` holds
  every such operation of the catalogue to it.
- **`private: "mail"`** (`chats`, `calls`, `clipboard`, `terminal`, `notifications`, `history`: the pages visited in the Browser) on a read says that its answer shows the person's own
  content of that kind. An RPC read with the app permission `mail.read`, `messages.read` or `clipboard.read` is
  private without saying so; `private: "none"` there means it holds none of it, such as a list of accounts. An
  os-cfg command that reads one says the same in its spec (`tests/private-reads.test.js`). A workflow with a step that
  reads one names the kind (`private`), and the person approves it with the workflow (`ai/permissions/WorkflowReads.js`).
  A search provider (`OmniSearchProvider`) says which kinds its results show (`static holds = ["clipboard"]`), or why none
  (`{ none: "<reason>" }`); the catalogue refuses one that says neither (`ai/permissions/PrivateSearch.js`).
  A search box searches as the person and shows them everything. What its state or command tells a program passes
  through `reportedResults` and `leftOutOf` (`desktop-shell/src/client/ReportedResults.js`): results of a private kind are
  neither listed nor counted, and `leftOut` names the kinds the search may show, whether something matched or not.
- **`returns: "own"`** on an RPC method or app command says that a finished run answers only with our own fixed
  words, numbers and ids, the names of apps and settings, and what the call was given. Every other result counts as
  something the conversation has read, however short it is, and so does a run that did not finish. Never declare it
  for a result that can hold a window title, a file's or person's name, or a text somebody else wrote.
- **One gate reads them** (`ai/permissions/PathGate.js`, `permissions/DeclaredPaths.js`). For the
  Assistant's tools, RPC calls, `os-cfg` lines and app commands it resolves links to the real file, then
  applies the protected places, the folders the conversation may use, and the profile's file rules, before
  the risk class is looked at. An installed app needs a files grant for each declared file, nested ones too.
- A link between the person's own files works. A link to a stricter place is refused with the real path
  named, so the next call can ask for that file itself.

### 11.3.2 Text from outside is rendered in one place (2026-12-22)

Text that our own code did not write (a model's reply, mail, chat, a store listing, a web page, a file
or its name, a person's or device's name) becomes markup in one place: `core/Security.js`, exported by
`@appmage/app-sdk`.

| To show | Use |
| --- | --- |
| a value inside a template | `escapeHtml(value)`, or `textContent` |
| markdown | `renderUntrusted(text)`; tags written in the text are shown as text, but for plain formatting such as `<kbd>` and `<br>` |
| HTML that has formatting (a mail draft, a store description) | `renderUntrusted(html, { format: "html" })`: formatting and links only |
| a picture from the web | `remoteImageHtml(url)`: a button naming the site; a person's click loads the picture |
| a link | `safeLink(url)`: http, https, mailto and tel |
| a form one app asks the system dialog to show | `sanitizeFormHtml(html)` (OsResourcePicker) |

`loadUntrustedRenderer()` loads the markdown parser; without the parser or the sanitiser the text is
shown as text. A picture that may be missing says what happens with `data-img-fallback="next|remove|icon"`.

**The pages' content policy** is a `<meta>` in `client/index.html`, checked by
`scripts/check-page-policy.mjs` (`--write` after changing an inline script there):

- only the page's own scripts run: files of this origin and the inline scripts of `index.html`, by hash;
- no event handler attributes, no `javascript:` links, no plug-ins, no other base address; forms and
  frames stay on this origin.

Exceptions, and what needs them:

| Allowed | Because |
| --- | --- |
| `'unsafe-eval'` | `os-cfg ui eval`, the calculator, layout expressions, Office (WebAssembly) |
| workers from `blob:` | the text editor's search, Office (an audio worklet is a file: `core/pcm-worklet.js`) |
| pictures, styles, connections and media are not limited here | store icons, map tiles, artwork and mail pictures a person allowed; inline styles everywhere; news and radio widgets. Pictures in untrusted text are held back by the renderer instead |

Built-in apps load no inline script and no script from another origin, and page script never holds the
session token ([Desktop Shell Integration](../../ui/desktop-shell-integration-architecture.md), "The
Unified Origin Mandate").

`frame-ancestors` can't be set in a `<meta>`; the gateway sends `frame-ancestors 'self'` with every
system page (`asSystemFile()` in `AppOrigins.js`).

A **widget or applet** a person installed has inline scripts, so its frame is a page of its own
(`/api/extensions/frame`), answered with its own policy: sandboxed, no network, only its own markup.

**Check:** `scripts/check-client-html-sinks.mjs` follows every value to `innerHTML`, `outerHTML`,
`srcdoc`, `insertAdjacentHTML`, `document.write` and `button()`, and fails on one that is not escaped,
on an event handler attribute, on an app that parses markdown itself and on a second escape function.
Markup that is ours by construction carries `// html-ok: <reason>`.

### 11.3.3 A state says what it holds before the Assistant reads it (2026-12-27)

What a window shows (open files and tabs, settings, a queue) is a `state(metadata, read)` of the app.
The Assistant, its helpers and stored workflows can find and read one only when it declares both:

```js
readTabs = state({ id: "browser.tabs", private: "history", returns: "others",
  intents: ["which tabs are open in the browser"], description: "…" }, function () { … });
```

- **`private`:** the private kind it holds (`PRIVATE_KINDS`), or `{ none: "why it holds nothing private" }`.
  When two would fit, take the stricter one.
- **`returns`:** `"others"` when titles, names, addresses or other text by somebody else can be in it: names of
  files, pages, downloads, pictures and machines too. `"own"` only for our own words, numbers and what the person
  or the Assistant set.
- **Without both** the state isn't in the catalogue, `do` doesn't open it, and its page refuses an agent
  (`STATE_NOT_FOR_AGENTS`, `ApplicationContract.read`, where every way arrives). The app's own components, the
  desktop and a person's own `os-cfg` on a development image go on reading it. `coverage.statesNotListed` of the
  catalogue names them.
- **With them** it is the entry `app:<app>:<state>`, a read. It asks as a command of the same kind does, and what it
  answers marks the conversation as that kind or as somebody else's text. `do` reads the window that is open; it
  opens none.
- **Not declared, on purpose:** states of Mail, Chat, Phone, Contacts, Calendar and Wallet, a clipboard request in
  Terminal, and the text of a document. The commands that read these ask by themselves.

A description or a guide names only a state that is declared. `tests/readable-states.test.js` keeps the list of all
readable states and fails on a name that leads to a closed one.

### 11.4 The app template, the SDK app shell and the compliance score (2026-12-07)

Requirement: apps the Assistant builds use our methods by default, look and behave like the
built-in apps (window controls included, single-tab and multi-tab), and carry a compliance score:
what they support divided by what our apps support.

- **SDK app shell** (`packages/app-sdk/src/client/app-shell.js`, served on an app's own origin as
  `/app-sdk/app-shell`). OsAppShellBase needs the system session and the desktop bridges, which an
  installed app never gets, so this is the same chrome and helpers rebuilt on the sandboxed SDK
  only: the app menu, the tab strip (`static tabs = true`, tabs remembered) or the slim single-view
  bar; theme tokens plus a token-only UI kit; `command(meta, fn)` / `state(meta, fn)` fields (risk
  required, `humanOnly` refused to the Assistant, input validated against the schema, `verify`
  enforced) on one executor shared by clicks, app code and `appmage.commands.run`; declarative
  `data-command` on buttons and forms (a backend command id falls through to
  `appmage.backend.call`); `ask`/`askText`/`toast` in the window; `t()` over
  `assets/locales/<language>.json`, OS-locale `formatNumber/Date/Time`, `lang`/`dir`; roles and
  names on all chrome; keyboard (menu F10, tabs Ctrl+T/W/Tab/1-9, dialogs trap focus);
  `remember`/`recall`, `beforeClose()`, offline banner, size classes (`data-os-size`), a bounded
  log and `?scene=<id>` → `showScene(id)` for listing screenshots. `appmage.states` joins the base
  SDK so the Assistant can read state readers.
- **Window buttons and the trusted frame.** The shell gives every installed-app window a native
  trusted frame (app name, icon, trust line and the window buttons) that the page cannot draw over
  or hide (§11.2 security 6). Inside it the SDK shell draws no window controls of its own: the menu
  and tabs become a toolbar under the frame (`data-frame="trusted"`). `hasTrustedFrame()` is true on
  a `<label>.app.localhost` origin, or when `AppMageWindow.trustedFrame` says so. Without a frame
  (a first-party-style host) the shell keeps the in-page minimize / maximize-restore / close
  through `AppMageWindow`, placed by `--os-window-controls-align`, never focusable.
- **UI kit pieces for designed views** (all labels through `t()`, numbers in the OS locale):
  `progressRing` (a goal: role progressbar, accent stroke, done state), `progressBar`, `stat`
  (label, value, unit), `quickActions` (chips bound to commands), `entryList` (icon, text,
  `<time>`, actions such as `iconButton` delete with a confirmation), `emptyState` (icon, title,
  first step), and the `app-hero` layout (stacks on phone widths). Input schemas may carry `unit`
  (`AppCommands` accepts it, at most 16 characters) beside `title`.
- **Template** (`creations/AppStarters.js`, `create new {kind:"app", appType:"full", shell,
  description, commands}`): app.json (description, category, version, `icon.svg`, window size,
  screenshot scenes, commands with risk and a `filter-items` front-end command), a generated
  `icon.svg`, the root component on `AppShell` laid out as a design rather than a schema dump (a
  hero with the first saving command as its primary action, other no-input commands as chips,
  the items as an `entryList` with times and delete, an `emptyState`, a search only once the list is
  long), a sandboxed backend with a working default per command, `assets/locales/en.json` holding
  every key the window uses, `docs/index.md` + `usage.md`, and `tests/commands.json` with an
  example per command. The creation guide tells the Assistant to redesign it for the app's purpose.
  Its `.grow` helper is scoped to rows (`.app-row > .grow`), and the UI kit keeps an input or
  select placed straight in an `.app-field` label at its own height (`flex: none`): a 12rem flex
  basis in that column label made Habit Tracker's name box 12rem tall (2026-12-09).
- **Listing pictures** (`AppStoreService.captureAppWindow`, `create screenshots` and publish): the
  app's window is opened afresh (an open one is closed and opened again, then left open; one opened
  for the picture is closed after) and captured alone through its ext-foreign-toplevel identifier
  (`appmage-capture/list-windows`, `grim -T`), so the Assistant's activity bar, the avatar or a menu
  over it are not in the picture; without window capture it falls back to the screen rectangle
  with menus closed (2026-12-09 store proof found both a stale window and overlays in pictures).
- **Compliance** (`creations/AppCompliance.js`) is the one definition: categories identity, shell,
  look, design (hero and primary action, empty state, no raw identifiers in visible text — catalog
  values, untitled input fields, data keys rendered as labels — and spacing on the `--app-space-*`
  scale), layout, commands, safety, a11y, i18n, state, privacy, docs, logging, listing media and
  integration, each item a static check (source text, never executed) returning pass or the
  reason. Items installed apps cannot have yet (OmniSearch provider, Open With, share target) are
  `available: false`: shown, not counted. **The score is a target, not a gate** (coordinator
  decision, 2026-12-07): the run check adds `compliance` and an informational `compliance` step and
  lists each missing item as a warning; the Assistant iterates toward 100% before packaging, but a
  low score never refuses a deploy, package or publish (only real safety and packaging problems
  do). Packaging returns `complianceSummary()`, AppStoreService puts it in `listing.compliance`,
  OSPortal `StoreService.listingCompliance` keeps it bounded with totals recomputed from the
  categories and marked `source: "publisher"`, the public catalogue returns it, StoreSource passes
  it to App Center, and the store details render it from the data (no copied list).
- Measured 2026-12-07 (50 counted items): the template scores 50/50 in both shell modes; the
  Water Tracker app as built the day before scores 28/50 (56%); recreated with `create new` and
  its own commands it scores 49/50 (its `ml` field had no title), and 50/50 after the design pass
  (ring hero, +250/+500/+750 ml chips, another amount with its unit, drinks with times and delete,
  empty state, goal in the menu). Rendered in Chrome on a `*.app.localhost` stand-in host: no
  page-drawn window buttons inside the frame, light and dark, phone width, no page errors.
- Open: the store should re-score the package itself rather than trust the device's numbers.
  Front-end commands still need the window path for the Assistant (11.1.2).
