---
title: Built-In App Development Guidelines
description: Mandatory architecture, UX, accessibility, localization, theming, and composition contract for AppMageOS built-in applications.
status: active
date: 2026-06-19
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: concept
---

# Built-In App Development Guidelines

## Frozen package and component ownership

The [Application Structure and Control Specification](app-spec.md) is the
authoritative implementation contract for source layout and component-owned control.
One app folder under `subsystems/web-runtime/apps/` contains its layout,
components, optional private backend, assets and tests. Desktop/login/lock and
shell contributions belong to a dedicated shell package, not ordinary app folders.
Shared SDK and OS capabilities stay outside individual apps.

Do not create mandatory per-app Domain/Feature/CommandRegistry or AI description
files. Declare `command(metadata, execute)` and `state(metadata, read)` fields on
the component that owns the behavior; ComponentBase handles registration,
execution bindings and cleanup through the shared engine. Real computation/
stores/controllers may be separate. The root app belongs in `src/client/components/`.
App-owned linked Markdown docs, vendors, tests and optional backend stay with the
package. No static command arrays or backward-compatibility authoring APIs.

Menu/hotkey/control bindings reference one capability ID and the same
human-and-agent executor. App docs serve humans, agents and code generation;
generated API references must not be duplicated manually.

## Scope And Authority

These rules apply to every built-in AppMageOS app and to reusable components exposed to the future power-user super app. They supplement the AppBuilder Framework Desktop Integration Notes and the per-app designs in [Desktop Apps Index](apps/desktop-apps-index.md).

Filesystem access and private runtime persistence must follow the [App Filesystem and Runtime Data Architecture](app-filesystem-and-runtime-data-architecture.md).

Before changing app UI, agents must read the current AppBuilder framework client guidelines,
kept with the framework:

- component standards
- token reference
- security checklist

If this document and current framework guidance disagree, reconcile both documents before implementation. Do not create an app-local workaround that silently forks framework behavior.

## Product Principles

1. The work area gets priority. App chrome stays in one compact row when space permits, avoids duplicate title/tool bars, and moves secondary actions into the app menu, command surfaces, or contextual panels.
2. Settings is the layout reference, not reusable source code. Extract shared behavior into named components instead of copying `OsSettingsShell` markup or CSS.
3. Every major feature is independently composable. A file tree, terminal session, browser view, editor, preview, or inspector works inside its standalone app and inside the super app without importing the standalone shell.
4. Desktop density must not compromise mobile use, keyboard access, touch targets, translations, or accessibility.
5. Host access stays behind narrow service/RPC boundaries. Components receive capabilities and data; they never acquire broad filesystem, process, browser, or window authority implicitly.

## Central Appearance And Typography Contract

App typography is an OS appearance setting, not component-local styling. `ApplicationClient.appearance` is the runtime source of truth; OS defaults and Settings metadata live in `src/client/appearance/AppearanceTokens.js`, while `OSThemeSelector` only synchronizes the persisted OS record into the manager.

- `--app-font-ui` / `--app-font-ui-size`: labels, menus, buttons, navigation, status, and general interface text.
- `--app-font-content` / `--app-font-content-size`: fields, text areas, editable documents, code/text editor surfaces, and user-authored content.
- `--app-font-terminal` / `--app-font-terminal-size`: terminal emulators and other fixed-cell console surfaces.

Components must consume these variables. They must not declare product font-family stacks or fixed base font sizes. Derived type-scale tokens such as `--ab-text-sm` remain valid when the framework computes them from the OS base scale. Compatibility aliases (`--font-sans`, `--font-mono`, and Bootstrap body variables) exist for older framework components but are not the preferred contract for new OS components.

The image provides Noto Sans, Noto CJK, Noto Color Emoji, JetBrains Mono, Nerd Font Symbols, and Adwaita icons as curated defaults. These are fallbacks, not a closed allowlist. Users may install fonts in their normal per-user fontconfig directory and enter any installed family in Appearance settings. System fontconfig and web appearance defaults must stay aligned. App icons use the shared framework/icon component and theme-aware icon assets; apps must not bundle private icon fonts or select an icon pack in component CSS.

Use the shared [UI Kit](../../ui/ui-kit.md) classes (`.os-sidebar`, `.os-sidebar-item`, `.os-sidebar-heading`, `.os-list-row`, `.os-toolbar`, `.os-tabs`, `.os-button`, `.os-field`, `.os-card`, `.os-page-title`) for those elements instead of app-local styling. The same element then looks the same in every app, and themes restyle it through `--os-*` tokens. Controls use the UI font (`--os-font-ui`); the theme's display font is only for page titles. When adopting a class, remove the app's own font, size, weight, height and state rules for that element: app rules win over the kit.

Theme, typography, locale, direction, and density changes are runtime changes. Apps must update without reload and must not cache resolved font values outside a renderer that requires an explicit refresh (for example xterm); such renderers subscribe to `appearanceChanged` and remeasure after updating.

Native and sandbox application propagation follows [Appearance and Third-Party Application Integration](appearance-and-third-party-application-integration.md).

## Standard App Composition

Every conventional app uses this composition:

```text
AppShell
├── AppMenuButton -> AppMenu
├── TabStrip (optional)
├── DragSurface
├── WindowControls
└── AppWorkspace
    └── ResizablePanelLayout (optional)
        ├── primary work area
        └── zero or more component-hosting panels
```

`AppShell` owns app chrome and orchestration only. Feature components own their content and commands. `AppWorkspace` uses all remaining width and height without page-level overflow; each component owns its local scrolling region.

### AppShell

The shared shell must:

- render a compact title/drag row and reserve `-webkit-app-region: no-drag` for every interactive descendant;
- host framework `TitleBarControls` or an AppMageOS adapter backed by the native WebKit/Wayland window bridge;
- expose one always-available menu trigger whose data model can be replaced or incrementally updated at runtime;
- optionally host tabs without adding a second chrome row unless available width requires it;
- expose slots for a small app identity, primary actions, status, and workspace content;
- collapse nonessential chrome before reducing the work area;
- degrade to mobile controls without showing meaningless native window buttons in a full-screen phone layout.

The shell must not inject generic Open/Save/Import/Export controls merely because
an app uses document tabs. File commands belong to the app's own toolbar/menu so
Text Editor, Draw, Photos, and future document apps do not acquire duplicate
chrome left over from a different editor implementation.

Normal built-in app reads use the session-local, range-capable
`/api/files/stream` endpoint also used by Files previews. Native app WebViews may
fall back to the capability-scoped `AppMageFS.open()` descriptor and bounded
`readRange()` calls, releasing the handle after consumption. Both paths keep large
text and binary payloads out of JSON RPC frames; `FileManagerRpc.readFile` is only
a final compatibility fallback, never the primary file transport.

Window move, minimize, maximize/restore, and close are capabilities supplied by the host. Web components must not assume Electron APIs or duplicate compositor policy.

The native host supports both decoration modes explicitly. Generic and third-party web windows default to `--decorated`, retaining compositor/GTK decorations. Framework-backed AppMageOS applications launch with `--client-decorated`; the native frame is disabled and the shared `OsAppShellBase`/`TitlebarControls` surface owns the compact titlebar. Login, lock, desktop, and overlay modes remain independently undecorated and must not mount ordinary app chrome. Built-in apps must never rely on an implicit decoration default.

### OsAppMenu And OsTitleBarControls

AppMageOS owns `OsAppMenu` and `OsTitleBarControls` as first-class shared OS components. Framework `AppMenu` and `TitleBarControls` are reference implementations and may supply reusable behavior, but they target SaaS navigation and Electron respectively. The OS variants must use the AppMageOS WebKit/Wayland window bridge, OS command model, framework tokens, translation manager, accessibility patterns, and component lifecycle. Never fork either framework component into an individual app.

Menu entries are data, not hard-coded DOM. Each entry has a stable command ID, translation key, enabled/visible state, optional shortcut, and optional checked/radio state. Runtime updates preserve focus and announce relevant state changes.

Window controls are a separate component. Their visual order follows OS policy and their accessible names are translated. RTL must not reverse conventional minimize/maximize/close semantics unless OS policy explicitly calls for it.

## Component Composition And Size

Large UI capabilities follow the framework `AdvancedAIWorkspace` and `AgentConfigurationView` composition pattern:

- one top-level orchestrator owns shared state, high-level events, and child coordination;
- independently useful visual regions are managed child components;
- tab or panel definitions map stable IDs to component types and configuration;
- non-visual state machines and persistence live in plain stores/controllers;
- children receive explicit state/capabilities and emit commands/events instead of reaching into parent DOM;
- the parent creates children through `createManagedComponent()` so lifecycle and component discovery remain consistent;
- the parent destroys observers, subscriptions, and managed children it owns.

`AdvancedAIWorkspace` demonstrates the correct ownership split with `ThreadStateStore`, `WorkspaceSidebar`, `WorkspaceChatArea`, and `WorkspaceChatInput`. `AgentConfigurationView` demonstrates data-driven tabs backed by separate `AgentConfig*` components. Their current line counts are not the target: the framework architecture calls for a small orchestrator, while the live `AdvancedAIWorkspace` and `AgentConfigSkills` have grown beyond that boundary. AppMageOS must apply the pattern more strictly.

Existing transitional `OsDesktopRoot` and `OsSettingsShell` files are also refactoring targets, not templates for new apps. New work must not add another feature region to those monoliths when it can be an owned child component.

Mandatory maintainability limits for handwritten UI code:

- top-level app orchestrator target: 200-400 lines;
- ordinary visual component target: at most 300 lines;
- 500 lines triggers mandatory decomposition review before more features are added;
- a handwritten UI component above 800 lines is prohibited without an architecture decision recorded in the relevant design document;
- line count is a warning, not permission to mix responsibilities below the limit. Extract a region earlier when it has its own state, lifecycle, commands, tests, loading/error states, or reuse value.

Do not split code into arbitrary fragments that still mutate one another's private state. A valid child component has a named responsibility and an explicit contract. Keep large token tables, schemas, and static data in dedicated modules so they do not obscure orchestration logic.

## Page Layout Policy

An OS app page layout should normally expose exactly one top-level app component. For example, `files-layout.js` mounts `OsFileManagerApp`; it does not describe the file manager sidebar, toolbar, tabs, preview, and dialogs itself.

The concrete app component may extend the shared `OsAppShellBase`:

```js
export class OsFileManagerApp extends OsAppShellBase {
  static appDefinition = {
    appId: "org.appmage.files",
    titleKey: "Files",
    menu: fileManagerMenu,
    tabs: { factory: createFileTab },
    panels: fileManagerPanels
  };
}
```

This inheritance is approved only for the top-level shell contract. `OsAppShellBase` owns lifecycle hooks, chrome slots, command routing, tabs, panels, profiles, and session restoration. The subclass supplies definitions, feature controllers, and factories. It must not grow into a file containing all child markup and feature logic.

Prefer composition everywhere below that single inheritance boundary. Feature components extend `ComponentBase` or `DesktopComponentBase`, not `OsAppShellBase`, so they can run inside the standalone app, another panel, or the super app.

The AI Assistant `mainLayout` pattern remains appropriate for SaaS applications where a single browser page owns public entry routes, a shared account header, project navigation, settings routes, and many product layers. It is not the default for an OS app window because it duplicates native app chrome, pushes feature structure into route configuration, and makes component reuse outside that route tree harder. AppMageOS layouts should use framework layers for true page boundaries such as login, lock, desktop, and app-host routes; app-internal tabs and panels belong to the top-level app component.

## Common OS App Shell Design

The shared implementation should use this ownership hierarchy:

```text
ComponentBase
└── DesktopComponentBase
    └── OsAppShellBase                         abstract orchestrator
        ├── OsAppChrome                       compact common row
        │   ├── OsAppMenu                     OS command/menu surface
        │   ├── OsTabStrip                    tabs and tab actions
        │   ├── OsDragSurface                 remaining draggable area
        │   └── OsTitleBarControls            Wayland host controls
        └── OsWorkspaceLayout                 maximum-size work area
            ├── OsPanelHost                   component leaf
            ├── OsSplitHandle                 accessible resizing
            └── feature components            app-owned children
```

Supporting non-visual modules:

- shared command execution: stable IDs, schemas, enablement, invocation and verification through `ApplicationContract`; no required app-local registry subclass;
- `OsAppSessionStore`: versioned user/app/profile tab and layout persistence;
- `OsComponentRegistry`: component manifests and factories used by standalone apps and the super app;
- `OsWorkspaceState`: split tree, panel visibility, focus, and active tab state;
- `OsWindowBridge`: narrow wrapper around native move/minimize/maximize/close capabilities.
- `OsAppInstanceService`: create, enumerate, focus, and reopen native app windows with explicit instance, profile, and startup intent.

The chrome row order is menu, tabs, flexible drag surface, optional contextual primary actions, and window controls. Tabs consume flexible width and overflow into a translated tab menu; they do not force the workspace narrower. Apps without tabs retain the same shell with a larger drag surface. On compact mobile layouts the chrome becomes a touch toolbar, native window controls disappear, and tab/panel overflow moves to sheets or menus.

For tabbed apps, the tab region order is search/tab-list toggle, new-tab action, then the scrollable tabs. Horizontal mode is the default. Its search toggle opens a vertical searchable tab drawer; vertical mode keeps a search field above its tab list. Horizontal tabs scroll when they overflow, and both orientations implement the matching ARIA arrow-key behavior. A lone horizontal tab label is hidden by default to recover space while the search and new-tab actions remain available; apps may opt in to showing it when the resource title is essential context.

Keyboard commands use the framework `ApplicationClient.hotkeys` / `HotkeyManager` as the single dispatcher. Components register through the `ComponentBase.registerHotkey()` lifecycle adapter so bindings are scoped and automatically removed by `destroy()`. Do not add global `keydown` dispatchers for app commands. Local key handling remains appropriate for established widget interactions such as list navigation, text editing, and ARIA tab behavior.

#### Keys in the menu

A key shown in the window's menu (`shortcut:` of an entry given to `setMenuModel()`) works without anything else: the shell runs that entry, so the key and the entry can't differ (`app-shell/MenuKeys.js`). Do not bind it a second time.

- **The app goes first.** The shell takes a key only when no handler called `preventDefault()`. A handler of your own for a key of the menu always calls it. A key event that code makes itself carries `cancelable: true`; on one that can't be cancelled the call leaves no mark, so the shell leaves that key to the app.
- **It does nothing** for a hidden or disabled entry, while a person types a key that belongs to the field, for a key of the focused control (Enter and Space on a button, the arrows on a slider), and while a dialog or menu is open (`aria-modal="true"`, `role="dialog"`, `role="menu"`). A dialog on an `osa-modal-backdrop` always has `role="dialog"` and `aria-modal="true"`; without them its keys act on what is behind it. For a panel or notice of your own that covers the app, override `menuKeysPaused(event)`.
- **Prefer `commandId`** to `action`, so the entry, its key and the Assistant run the same command.

`system-ui-server/tests/menu-keys.test.js` reads the menus of all apps and fails on a key that is none, one shown twice, or one on an entry that does nothing. The keys in right-click menus are not covered by this: the list or the page binds those itself.

#### Keys in text fields

While a person is in a text field, the keys that type, move the caret, select, copy, paste, delete and undo belong to that field. This covers Ctrl+A/C/X/V/Z/Y, Ctrl+Shift+Z, Left, Right, Home and End with or without Shift and Ctrl, Backspace, Delete and every character.

- **A key handler outside the field** (on the window, the document, a list, a menu) starts with `if (fieldOwnsKey(event)) return;`. A handler that refuses `selectstart` asks `textFieldOf(event)` first. Both come from `@appmage/app-sdk/component`. Do not write another test for `INPUT` or `contenteditable`.
- **A window with a closed inside** (`attachShadow({ mode: "closed" })`) stops its key events at its own root (`keepKeys` in `OsRecoveryKeyReveal.js`): the page can't see that a field in there has the keyboard. `tests/closed-windows-keep-their-keys.test.js` fails on one that doesn't.
- **`HotkeyManager` already does this.** A hotkey on such a key works only outside text fields.
- **Enter and Space press the focused button or link first.** `HotkeyManager` leaves both keys, without Ctrl or Alt, to a control that has the focus, so a shortcut on one of them works only when no control has it. A handler of your own on the document or the window asks `controlOwnsKey(event)`.
- **A slider keeps the keys that move it**: the arrows, Home, End, Page Up and Page Down (`input type="range"`, `role="slider"`); so does a `select`. Radio buttons keep the arrows. **Space on a slider is the app's**, because it does nothing there: in Media it still plays or pauses after the volume was changed. `controlOwnsKey(event)` answers this too.
- **A mouse click on a tool button gives the focus back** in an app where Space or Enter alone does something: to the canvas or timeline that had it, or to the page. Space then plays or pans instead of pressing the button again. A button reached with Tab keeps both keys, and so does everything in a dialog, a form or a menu. `HotkeyManager` does this for shortcuts registered with it; an app that handles Space itself calls `this.appClient.hotkeys.useSpace()`.
- **Shift+Tab is `event.key === "Tab"` with `shiftKey`.** WebKitGTK itself reports it as `Unidentified`; the client core (`LatinShortcutKeys.js`) names it before any handler of the page runs, so do not test `event.code`. A page or a dialog that keeps Tab inside must be tried with Shift+Tab on real keys.
- **A global shortcut** (`wayfire.ini`, the defaults in Settings) needs Super or Alt, or a key that is not used for text. The compositor takes a bound key before any app sees it.
- **Never change a field's text or selection while a person is in it.** Hold the new value until they leave the field, as the Browser's address bar does, and do not select everything again when the window gets the keyboard back.

`scripts/check-text-field-keys.mjs` (build, `just sync`, `just check-agent-docs`) fails on a handler or a binding that breaks this. When a handler's element can never hold a text field, write `// not-a-text-field: <reason>` above the line that adds it. `system-ui-server/tests/browser/text-field-keys/run.sh` presses the real keys in WebKit.

#### The menu of a text field

Every text field has the same menu: Undo, Cut, Copy, Paste and Select all, and only Paste in a password field, also while its text is shown. It opens with the right mouse button, a long touch, the Menu key and Shift+F10. A new field has it without doing anything: `ApplicationClient` installs `core/EditMenu.js` once for the page, before any other listener. While it is open the field keeps the focus and its selection.

- **Do not add a `contextmenu` listener for a text field**, and none on the window in the capture phase: it would run instead of the menu.
- **To add an entry or replace the menu**, listen for `EDIT_MENU_EVENT` on the field or above it (from `@appmage/app-sdk/component`) and change `event.detail.items`. `preventDefault()` on it means that the app shows its own menu; write `// own-edit-menu: <reason>` above that line.
- **A surface that takes text but is no field**, such as the terminal, calls `openEditMenu(field, { x, y }, items)`.
- **Fields in a closed shadow root** need `watchEditMenu(root)`, because the page can't see into it. `EDIT_MENU_EVENT` is not sent for them and nothing on the page leads to the field. A menu whose field is inside `data-human-only` has that mark too.
- **The shell's own dialogs** have no page code of ours. Their field keeps the same entries of WebKit's menu (`dialog_menu_keeps` in `shell/src/bridge.rs`).
- **The lock screen has no menu**, no permission to read the clipboard (`Profile::Lock` in `shell/src/view_profile.rs`) and no button that shows the password: it runs in the locked session, whose clipboard is the owner's. The sign-in screen has a session of its own and keeps Paste.
- **Spelling suggestions** are not offered: WebKit gives them only in its own menu, not to a page.

`scripts/check-edit-menu.mjs` (build, `just sync`, `just check-agent-docs`) fails on code that takes the menu away. `system-ui-server/tests/browser/edit-menu/run.sh` uses it in WebKit with the mouse, the keyboard and touch.

#### Date fields

Use `<input type="date">` (or `datetime-local`) as it is. After a click into it a person can type the date, `01/03/2027`; the calendar opens from the sign at the field's end and with Alt+Down. `core/DateFields.js` does this for every page, because WebKit opens its calendar on each click and that small window takes all keys. Leave about 30 pixels free at the end of the field for the sign, and add no button of your own for the calendar. `calendar/tests/live/date-field.live.mjs` tries it with a real mouse and keyboard.

#### The menu key

WebKitGTK sends a page no `contextmenu` event for the Menu key or Shift+F10. `core/MenuKey.js`, installed once by `ApplicationClient`, makes that event at the element that has the focus. A menu that listens for `contextmenu` therefore works with the keyboard without more code.

- **Do not handle the two keys in an app.** Listen for `contextmenu`, use `clientX` and `clientY` of the event, and call `preventDefault()`.
- **A list that keeps the focus on itself** and only marks its current item calls `setMenuKeyTarget(list, () => element)` (from `@appmage/app-sdk/component`) and answers with the element that is meant, or with null for the list's empty area. The same list is used when nothing in the window has the focus. Call the function it returns in `destroy()`.
- **While a question is open** the page is inert, or a dialog lies over the list: the keys open nothing.
- **Rows must take the focus** (`tabindex`) or be named this way; otherwise the keyboard reaches no row and no menu.
- **Give the focus back** to where it was when the menu closes. The shared context menu does so.

`scripts/check-edit-menu.mjs` fails when the page no longer installs it.

#### Global shortcuts and wayfire.ini

A global shortcut is a binding in the person's `wayfire.ini`, which the compositor reloads when it changes. `system-ui-server/src/client/core/ShortcutKeys.js` is the one description of keys, `src/server/desktop/GlobalShortcuts.js` the one list of shortcuts a person can change.

- **Record `event.code`, never `event.key`.** Wayfire compares physical keys and knows them by their evdev names (`KEY_LEFT`, not `KEY_ARROWLEFT`). Use `ShortcutRecorder`, which also follows the Super key: WebKitGTK reports `metaKey: false` while Super is held, so a page shortcut with Super never runs and belongs in the compositor (`scripts/check-text-field-keys.mjs` refuses one). For the Super key itself use `isSuperKey(event)`.
- **Show keys with `keysOf(value, letters)`.** `letters` (from `getGlobalShortcuts`, on the server `service.keyboardLetters()`) says what is printed on the person's own keyboard; pass it to `normalizeShortcut` and `appMenuKeys` too.
- **Change one with `OSConfigurationRpc.setShortcut`.** It refuses keys in use (also a plugin's default from Wayfire's metadata), saves the choice as `bindings` in the `keyboard` settings, writes only that option and reads it back. Nothing else writes these options.
- **A new shortcut** gets its default in both shipped `wayfire.ini` files, an entry in `GLOBAL_SHORTCUTS` when a person may change it, and a name in `ShortcutNames.js`. A key a plugin binds in code goes into `PLUGIN_DEFAULTS`; a test compares that list with the plugin sources.
- **Only the Settings window can hold the shortcuts back** while it records (`[shortcuts-inhibit]` in `wayfire.ini`, the `record-shortcut` action of `AppMageWindow`).

`system-ui-server/tests/compositor/global-shortcuts/run.sh` presses every key in the real Wayfire and WebKit.

Monitors, pointer, animations, workspaces and power live in the same `wayfire.ini`. The session server changes it only with `changeWayfireIni(service, user, (text) => newText)` from `src/server/desktop/WayfireIni.js`: it reads, changes and writes under one lock, so two settings saved at once both stay, and puts a whole new file in place, so a full disk leaves the old one. Do slow work, such as running a command, before the call. Pass `{ always: true }` only when Wayfire has to read an unchanged file again. `scripts/check-wayfire-ini-writer.mjs` (build, `just sync`) fails on any other write from server code.

The programs that prepare the file at sign-in (`mkosi.extra/usr/lib/appmage/`) can run while the session server does. Both take the kernel's lock on `~/.config/.wayfire.ini.lock` (`flock`) from the read to the write. A program waits at most two seconds and then goes on without it, so a stuck one never holds up a sign-in; root does not take it, because the person owns the folder. The same check fails on a program in `mkosi.extra` that names the file and does not take the lock.

#### Failures reach the person

- **Not known is not empty.** Never turn a failed read into `[]`, a default or a made-up value. In Settings, leave a page's
  main read uncaught: the shell shows the page of `SettingsReadGuard.js` with Try again.
- **An action says when it failed**, in a translated sentence, without the raw error. Settings pages use `attempt()`
  (`panels/helpers/panelProblems.js`). Whatever opens an app or a file from the desktop uses `openOrTell()`
  (`desktop-shell/src/client/OpenFailure.js`): the launcher or menu is already closed, so it is a notification.
- **A control that changes nothing is removed**, not shown until somebody builds it.

### Visual Shell Contract

Desktop apps use one compact chrome row above the work area:

```text
┌──────────────────────────────────────────────────────────────────────┐
│ [☰] [⌄] [+] [ tab ][ active tab ]··drag space··[ — ][ □ ][ × ] │
├──────────────────────────────────────────────────────────────────────┤
│ optional app-essential toolbar: path, address, find, or session info │
├──────────────────────────────────────────────────────────────────────┤
│                                                                      │
│                         maximum work area                            │
│                                                                      │
└──────────────────────────────────────────────────────────────────────┘
```

- `☰` is the only app-menu trigger. Apps must not add separate File/Edit/View menu buttons or a second overflow menu.
- The tab strip is always supported, even when only one tab is open. The new-tab control is part of the tab system, not another app menu.
- The flexible empty portion of chrome is the window drag surface. Interactive regions are explicitly non-draggable.
- Window controls are common and never implemented by an app.
- A second row is allowed only for controls intrinsic to the work: browser address/navigation, file path/search, editor find/replace, or terminal session/search. It disappears or compacts when unused.
- Status bars and permanent toolbars are opt-in. Prefer contextual overlays or panels when they preserve more work area.

On mobile, chrome becomes `[☰] [active title] [tabs]`; the tab button opens a tab sheet, native window controls disappear, and essential toolbar controls wrap or move into a sheet without horizontal page scrolling.

#### Single-window apps: the title bar standard

A single-window, non-tabbed app does not add a sidebar brand, a page heading or a header row for
its view switch and search. It declares them in the title bar instead:

```text
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [☰] leading: [Discover|Library|My creations]  center: [⌕ Search apps  Ctrl F]  ··drag ≥ max(96px,10%)··  trailing: [⤓ 1][KB]  [—][□][×] │
└──────────────────────────────────────────────────────────────────────────────────────┘
phone: [Discover ⏷] ··title/drag ≥ 64px·· [⌕] [KB] [⋯] [×]     (⋯ ends with Window: Minimize, Maximize)
```

The contract (slots, kinds, commands, collapse order, sizes, keyboard and accessibility) is in
[Application structure and control, "Title bar"](app-spec.md#title-bar). Review checklist
for an app adopting it:

- Every item is an existing `command()`; only a human approval gate is `humanOnly`.
- At most 3 leading, 1 center and 3 trailing items; the most used control gets `priority >= 90`.
- The app's name appears once (the window title), not again in a sidebar or a heading.
- Filters that belong to the content stay in a slim row under the bar, never in it.
- The app is checked at 1200, 800 and 390 px wide, and its UI batches address bar items by
  `data-command`.

### Dynamic Rich Menu Contract

`OsAppMenu` renders a fully app-defined, hierarchical menu model. It supports actions, separators, headings, submenus, checkbox/radio choices, key hints, badges, secondary text, recent-item rows, compact previews, and registered interactive menu components. It is not restricted to plain dropdown items.

```js
{
  id: "workspace",
  type: "submenu",
  labelKey: "Workspace",
  icon: "layout-sidebar",
  visible: ({ app }) => app.supportsPanels,
  children: ({ state, commands }) => [/* current state-derived entries */]
}
```

The model is evaluated against an immutable app-state snapshot whenever relevant state changes or immediately before opening. Commands belong to their owning components and the shared execution engine; menu nodes reference command IDs rather than embedding business logic. Submenus may be nested, but frequently used actions remain in the first level. Rich content must be a registered component with explicit props; arbitrary HTML and app-supplied scripts are prohibited.

Desktop presentation is a compact anchored popover that opens from the inline-start menu icon and stays within the window. Compact/mobile presentation is a navigable sheet. Both use the same model and provide complete pointer, touch, keyboard, focus-return, screen-reader, LTR, and RTL behavior. Opening a submenu replaces or advances the active menu view on narrow screens instead of creating off-screen flyouts.

Desktop, panel, dock and tray context menus use the cross-WebView request/final-payload broker. Requests carry an origin, logical anchor and command arguments. The desktop constructs privileged entries and publishes one final model. A full-output transparent overlay captures outside pointer presses; Escape, focus loss, replacement requests and invocation close it. Never use same-document events between native WebViews or size the overlay to the menu itself.

### Multiple Instances And Startup Restoration

Every built-in app supports any number of windows and any number of tabs per window. `New Window` creates a new `windowInstanceId`; it never focuses or reuses the current window unless the user explicitly chooses an existing instance. The app launcher and dock `New Window` action use the same `OsAppInstanceService` command as the in-app menu.

The native shell accepts an app ID, unique window-instance ID, profile ID, startup intent, and optional initial resource. Repeated launches of the same GTK application ID must create a new native window rather than merely activating the first one. The desktop window model groups instances by `appId` while addressing actions by `windowInstanceId`.

Shared startup settings mirror browser behavior and are stored per `{unixUser, appId, profileId}` through OS configuration, not as unrelated per-window `localStorage` values:

```js
{
  startup: {
    behavior: "new" | "restore-last-session" | "open-configured",
    configuredResources: []
  },
  tabs: {
    restorePinned: true,
    confirmCloseMultiple: true
  }
}
```

`new` opens the app-defined default tab. `restore-last-session` reconstructs the last clean or crash-recoverable set of windows and tabs. `open-configured` opens user-selected locations, files, URLs, or profiles appropriate to the app. An explicit `New Window` defaults to a clean window; `Reopen Closed Window` and `Restore Previous Session` are separate commands so startup policy is never surprising.

`OsAppSessionStore` persists a versioned window graph containing window IDs, profile, tab order, active tab, pinned tabs, app-safe tab descriptors, panel layout, and bounded recently closed tabs/windows. Writes are debounced and atomic. The store records no credentials, PTY output, arbitrary page DOM, or transferable capabilities. Dirty editor buffers use a separate recovery-draft facility and are referenced from session state.

Required source organization (implementation sequencing is tracked separately):

```text
subsystems/web-runtime/
├── packages/app-sdk/                         shared bases and control/binding engine
├── packages/os-services/                     shared OS capabilities (later extraction)
└── apps/files/
    ├── app.json                              identity and launch/package entries
    ├── src/client/
    │   ├── files-layout.js
    │   ├── OsFileManagerApp.js                app-level composition/commands/state
    │   ├── FileManagerState.js                only where shared state is justified
    │   └── components/
    │       ├── FileLocationSidebar.js         component-owned commands/state
    │       ├── FileToolbar.js
    │       ├── FileView.js
    │       └── FilePreviewPanel.js
    ├── docs/                                 linked canonical Markdown guides
    ├── assets/
    └── tests/
```

### Tabs, Persistence, And Profiles

The shared tab component implements the [W3C WAI-ARIA tabs pattern](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/) with `tablist`, `tab`, and `tabpanel`; roving focus; arrow, Home, End, Enter/Space, and optional Delete behavior; and visible selected/focus states.

Tabs use serializable descriptors rather than serialized DOM:

```js
{
  id, componentType, titleKey, resourceRef, profileId,
  pinned, dirty, viewState, schemaVersion
}
```

Persistence is versioned, bounded, and scoped to `{unixUser, appId, profileId}`. Never store secrets, raw credentials, unsaved sensitive content, or transferable host capabilities in tab state. Restore missing resources as recoverable error tabs. Restore lazily so a large session does not block first paint. Profiles select independent tab sets and app preferences without changing authenticated OS identity.

### ResizablePanelLayout

The workbench layout is a reusable recursive split tree with leaf panels. A leaf hosts a component by stable component type and instance state; it does not contain app-specific markup in the layout engine.

Required behavior:

- horizontal and vertical splits with pointer, touch, and keyboard resizing;
- collapsible/show-hide panels and commands to restore hidden panels;
- minimum sizes, bounded ratios, double-click reset, and layout presets;
- persistence scoped with the same user/app/profile identity as tabs;
- responsive transformation where secondary panels become drawers, sheets, tabs, or sequential views instead of unusably narrow columns;
- resize propagation through `ResizeObserver`, not polling or viewport-only assumptions;
- separators with appropriate ARIA semantics, value information, focus state, and keyboard controls.

Use CSS Grid/Flexbox and logical properties. Components respond to their allocated container because the super app may place them in a narrow panel on a wide screen. `ResizeObserver` is the platform primitive for reacting to element size changes ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/ResizeObserver)).

## Framework Component Rules

- All components extend framework `ComponentBase`, call `applyStyles()`, implement cleanup, and follow the framework lifecycle.
- Reuse framework components and utilities before creating an AppMageOS equivalent, except for the deliberately OS-owned `OsAppMenu` and `OsTitleBarControls` defined above. Current reusable/reference primitives include `AppMenu`, `TitleBarControls`, `LanguageSelector`, `ThemeSelector`, `Menu`, file preview/upload components, and workspace/sidebar examples.
- Use Bootstrap `--bs-*` brand tokens and framework `--ab-*` behavior tokens. Do not introduce app-local color, radius, shadow, transition, type-size, or z-index constants when a framework token exists.
- Prefix component CSS classes. Keep visual CSS in component styles or approved app stylesheets, not inline `style` attributes.
- Interactive elements implement default, hover, focus-visible, pressed, selected/current, and disabled states. Hover-only functionality is prohibited.
- Respect `prefers-reduced-motion`; animation must never be required to understand state.
- Use semantic HTML and native controls first. Custom composites follow the applicable WAI-ARIA Authoring Practices pattern.

## Localization And Bidirectional Layout

All user-visible strings, accessible names, tooltips, empty/error states, menu labels, tab titles, and status text use framework translation keys. Static DOM uses `data-i18n` and translated attributes; dynamic strings use `this.t(key)` or the framework translation manager. Do not concatenate translated fragments when placeholders or plural-aware messages are required.

### Standard Translation Attributes
`TranslationManager` automatically discovers and translates these attributes across rendered component subtrees:
- `data-i18n="Token"`: Translates `textContent` / inner text of the element.
- `data-i18n-title="Token"`: Translates the `title` attribute for tooltips.
- `data-i18n-aria-label="Token"`: Translates `aria-label` for screen readers and accessibility.
- `data-i18n-placeholder="Token"`: Translates form input `placeholder` text.

### Complete Multi-Language Coverage
Every token in `en.json` must have authentic localized equivalents across all supported distribution languages (`es.json`, `ar.json`, `ta.json`, `hi.json`). English placeholder fallbacks in non-English dictionaries are prohibited.

### Dynamic Lifecycle & Subsystem Propagation
The framework `TranslationManager` owns document `lang` and `dir`. Layouts and subsystems must:

- use `inline-size`, `block-size`, `margin-inline`, `padding-inline`, `inset-inline`, and `border-inline` instead of physical left/right rules where direction matters;
- use `start`/`end` alignment and mirror directional icons only when their meaning is directional;
- derive keyboard navigation direction from computed direction where visual order changes;
- update live on `language:changed` / `displayLanguageChanged` without reload;
- propagate system locale (`LANG`, `LANGUAGE`, `LC_MESSAGES`) via `systemctl --user set-environment` and `~/.config/environment.d/10-locale.conf` to native processes and WebKit WebViews;
- test at least one LTR locale and one RTL locale.

### Text direction

The layout follows the interface's language, and each text follows its own content. In Arabic `- milk`, `/home/user`, `+1 202 555 0123` and `5 files` keep their order instead of showing as `milk -`. The shared code does most of it (`core/TextDirection.js`, installed by `ApplicationClient`, and rules in `framework-base.css`):

| Text | What happens | What an app does |
|---|---|---|
| Text fields and editors | each paragraph by its first letter; a number from left to right | nothing |
| A name, path or number in a sentence | `t("… {name}", { name })` keeps the value in its own order | use a placeholder, never join strings |
| A single text, such as a file name or an address in a list | marked when it needs it; it stays on the side where the layout puts it | give the text an element of its own, not beside an icon or another text |
| What a person wrote in several paragraphs: a message, a note | each paragraph by its first letter | class `os-own-text` |
| Code, key names, terminals (`pre`, `code`, `kbd`) | from left to right | nothing |

- **Do not set `direction` or `dir="rtl"`** on a text because the interface is Arabic.
- **A range** such as `10:00 – 11:00` or `5 - 10` is read in the language's direction and is left alone.
- **A sentence value can hold two invisible signs** in Arabic. Do not take a file name or a path from a translated sentence.

`system-ui-server/tests/browser/text-direction/run.sh` measures the order on screen in WebKit.

CSS logical properties map layout to writing mode and direction rather than physical sides ([MDN](https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_logical_properties_and_values)).

## Theme Contract

The OS appearance setting is the source of truth. Apps consume the framework/OS theme bridge and root `data-bs-theme`; they do not keep an independent theme preference. Theme changes update open app windows and components without reload.

Light, dark, system-following, and named OS themes remain legible through tokens. Components do not branch business logic on theme or assume only literal `light` and `dark` values exist. Set `color-scheme` through theme definitions so native controls match. Test contrast, focus, hover, selected, disabled, overlays, scrollbars, and empty/error states in both light and dark modes.

## Responsive Contract

Mobile responsiveness is mandatory even for desktop-first apps.

- No app requires a viewport wider than 320 CSS pixels for core workflows; inherently two-dimensional content can scroll within its own region. This aligns with [WCAG reflow guidance](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html).
- Use container-driven layout for reusable components and framework/Bootstrap breakpoints for page-level changes.
- Tappable controls are at least 44 by 44 CSS pixels on touch layouts; compact desktop controls may use framework control tokens.
- Account for safe-area insets and virtual keyboards in fixed/sticky mobile controls.
- Replace side-by-side secondary panels with drawers/sheets or navigable views on compact layouts.
- Never depend on hover, right-click, a mouse, or a physical keyboard for required functionality.

Required visual checks are narrow mobile, mobile landscape, 800x600 minimum desktop, common laptop, large desktop, 200 percent zoom, LTR, RTL, light, and dark.

Compact utility apps such as Calculator retain a task-shaped maximum content
measure inside larger resizable windows. Their keypad or control matrix must
not stretch indefinitely with the viewport. Secondary panes become overlays
at narrow widths, and document-only chrome such as tabs is disabled when the
application has no document collection.

## Keyboard And Screen Reader Contract

- Everything that the pointer can do works from the keyboard, and the place of the keyboard focus is always visible.
  An inline `outline: none` takes the ring away and no style sheet can put it back, so markup never has one.
- A button that shows only a picture has a name: a static `aria-label` with the same words in
  `data-i18n-aria-label`, or a translated `aria-label` or `title`.
- `scripts/check-client-controls.mjs` (build, `just sync` and `scripts/test-all.sh`) fails on both. It has no exceptions.

## Super App Composition Contract

The super app is a workbench, not a bundle of iframed standalone apps. It composes the same feature components used by standalone apps through manifests:

```js
{
  type, version, titleKey, icon,
  capabilities, commands, defaultSize,
  serializeState, restoreState
}
```

Components communicate through typed commands/events and narrow injected services. They do not query another component's private DOM or global mutable state. The workbench owns placement, tabs, splits, profiles, persistence, focus routing, and command discovery. Components own feature state and declare required capabilities. Sandboxed/isolated surfaces remain permitted for untrusted web content such as browser pages.

## Security And Native Integration

Built-in apps load no inline script and no script from another origin. Page script never holds the session
token: requests to the system origin carry it by themselves.

Follow the framework client security checklist. In particular, do not insert user-controlled strings with `innerHTML`, expose filesystem paths or command execution through generic RPC methods, or put secrets in browser storage.

Every native RPC validates the authenticated Unix user, normalizes and authorizes resource identifiers, constrains operations to its declared capability, and returns structured errors. File manager, terminal, and browser components require separate capabilities. A super-app container must not aggregate those privileges into a universal client API.

## Definition Of Done For An App

An app is not complete until it has:

- a design document and tracked task;
- a standalone composition using the shared shell where applicable;
- reusable feature components with explicit inputs, events, services, and serialization contracts;
- framework tokens/components and all interaction states;
- live OS theme switching and verified light/dark rendering;
- framework translations, live locale changes, and verified LTR/RTL layout;
- mobile, minimum-desktop, zoom, keyboard, touch, and reduced-motion checks;
- accessible menus, tabs, panels, dialogs, focus behavior, and status announcements;
- capability-scoped native integration and security review;
- the first-run behaviour required by [First-Run Experience and Connectivity](../../../specs/first-run-experience-and-connectivity.md): checked in the live session, offline, behind a captive portal and signed out; uses the shared connectivity signal and availability resolver, no ad hoc checks;
- unit/component tests plus visual validation in the running VM via `just sync` and `just screenshot`;
- synchronized updates to the per-app design and this guideline when shared contracts change.

Do not rebuild the OS merely to validate app UI; use the live VM workflow unless the user explicitly requests an image rebuild.

## Shared document save invariants

`OsAppShellBase.saveFile` snapshots the content sent to the asynchronous write.
Only that snapshot becomes `originalContent`; edits arriving during the write
remain dirty. Do not mark a newer live buffer saved merely because an earlier
write completed.

Save As preserves the previous path/title when writing fails or throws. If the
active tab changes while the destination picker is open, it rejects with
`STALE_TARGET` before writing. Apps overriding persistence must preserve these
invariants and independently verify their domain-specific artifact. Regression
coverage is `tests/app-shell-document-save.test.js`.

A saved or replaced file keeps the exact permissions it had, whatever the
session's umask (`keepMode` in `runtime-kit/AtomicPersistence.js`). Where the
drive or share refuses the change, the file is saved with the tighter
permissions instead of failing.
