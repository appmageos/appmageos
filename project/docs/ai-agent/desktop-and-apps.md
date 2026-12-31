---
title: Desktop and First-Party Applications
description: Token-efficient map of desktop surfaces, built-in applications, and agent control selection.
guide: developer
version: 0.2.0
last_updated: 2026-12-26
maturity: preview
topic_id: agent.desktop
token_budget: 1450
---

# Desktop and first-party applications

Desktop, panels, overlays and avatar have isolated native-managed WebKit
surfaces; ordinary apps use Wayland windows.

Source is not installation. `os-cfg contracts list apps --json` derives from
`BUILTIN_APPS`; `os-cfg contracts app <appId> --json` reads one contract.
Route is not internal view/tab/record state. Coverage across the built-ins remains
partial; full coverage requires reviewed operations, not visible buttons.

Experience/3D is a global `experience_overlay` runtime surface, not a
built-in per project. Discover `ExperienceRuntimeRpc.getCapabilities` and
`listEntryPoints` before creating a session; then bind its `sessionId`,
project/entrypoint and generation. Use structured Runtime Bridge requests
through `sendRequest` and verify same-session status, world/entity state or
events. Canvas pixels and `UiController.eval` are not runtime verification.

## Keyboard shortcuts

Never answer shortcut questions from memory (Super + E is Files here). Read
`docs show guide:user/desktop/keyboard-and-shortcuts`.

## Everyday controls

Recording and the background have plain commands; the user asking for them is the
approval (they run without asking in Default):

- `os-cfg record start` records the screen. Add `--mic` for the user's voice and
  `--desktop-sound` for what the computer plays. `os-cfg record start --voice`
  records just the voice, sound only, into `~/Music/Recordings`. Stop with
  `os-cfg record stop` (`pause`/`resume` keep one video); `os-cfg record status` shows what is recording.
- `os-cfg wallpaper change calm dark` picks a picture that looks that way, or says none fits.
  Plain `wallpaper change` moves the default to its next picture.
- Webcam takes, edited video: `os-cfg studio capture start`.
- Documents: `read_file` returns the text of a `.docx` or `.pdf`. To change one, open it
  (`DesktopAppRegistryRpc.openFile`) and use Office's own commands through `os_semantic_ui`:
  `office.writer.append-plain-text`, then `office.writer.save-docx`. Ask for both up front
  (one card); never rewrite it by script.
- Sheets and PDFs: Office's own commands read, fill and search them (`caps office`).
- "How do I …": `HelpRpc.searchGuides`, `getGuide`; `help.guide.open` shows one
  (`docs show org.appmage.Help/usage`).
- Undo: `OSConfigurationRpc.undoSettingsChange`.
- Welcome tour: `DesktopWindowRpc.startWelcomeTour`.
- Focus: `NotificationRpc.setFocusMode`.
- Displays: `os-cfg monitors`. Power: `os-cfg power`; suspend may be off.

## Control selection

1. Search `os-cfg commands --json` for a domain command.
2. Inspect the owning app's generated RPC references and describe the exact
   RPC when no category command exists.
3. Inspect the selected app contract's semantic commands/controls and resolve
one ready live window/controller/generation before acting; replacement invalidates the plan.
4. `automate search` for a higher-level verified plan over those same paths;
   inspect the selected result and its actual execution capability.
5. In a development image only, use bounded `ui eval` for diagnosis, never
   as a saved public selector API. Installed images allow exact semantic
   `os-cfg ui resolve`/`semantic`, but reject raw selector/eval batches.

For an already-open Settings window, use its generated view IDs and the
`settings.panel.open` semantic command to select a panel such as `wifi`.
Pass `--value '{"panelId":"wifi"}'`; verify the returned
`ready` or `locked` phase before resolving controls in that view. `locked`
means navigation succeeded but administrative access did not.

Calculator: semantic `calculator.evaluate` takes `--value '"6×7"'` and verifies formula/value.
Describe commands for clear, modes and history; Boolean settings take JSON
booleans. History selection uses an observed entry, rejecting changed
formula/result pairs. Clearing history is destructive. Dev-installed evidence
exists; release-image qualification is pending.

In Text Editor, `text-editor.find` takes `--value '{"query":"deadline"}'` for one
loaded tab and resets the search options. `text-editor.append-plain-text` takes
`{"text":"…","path":"…"}` (`path`: the document's file, if any; the app's state
gives it) and verifies the buffer, **not** a saved file. `document.save` takes
the active tab's exact path. To change an
open document, prefer `text-editor.document.replace-text`: it keeps unsaved
edits and is one undo. File edits show there too. Overlapping unsaved lines
(`changedOnDisk`) wait for `text-editor.disk-change.compare`, `.reload` or
`.keep`; the last two lose one version and ask first.

Camera, Scanner and Print Queue use focused app contracts/guidance. Camera has
dev-installed evidence, not proof of release/device availability.

For an exact live Terminal window, `terminal.new-tab` or its matching Action
calls the existing panel's new-tab callback and verifies a new active session
ID. Dynamic session/tab IDs come from live state; use owned Terminal RPCs for
input/output, and never treat PTY input admission as command success.

The built-in Assistant is `org.appmage.Agent`. Its owned `AiAgentRpc` methods
cover conversation, threads, backend status and approvals. Bind an exact
thread/approval ID and inspect history or turn status. Prompt dispatch is
not a completed reply; tool approval needs the user's decision.

App Center owns typed provider browse, install/update, repository, content
and container RPCs. Bind exact provider/app IDs and verify installed, task
or runtime state. Provider elevation still applies; the immutable root is
not an apt/pacman target.

`FileManagerRpc` is shared by Files and source-proven document/media apps.
Describe one needed method for an authorized user path and read back state;
ownership metadata does not make immutable roots writable.
For a visual Files folder view, resolve one exact live window and invoke
`files.navigate` with a canonical absolute path. Its result names the live
tab, path and listing generation; verification requires that same tab/path
to finish listing (`ready`). A changed address bar, failed listing or stale
older response is not success. Dynamic folder tabs are live state, not routes.

For shell discovery, use `ui surfaces --compact`, then
`contracts search desktop --kind ui`. Resolve the actual live surface before
acting; static shell definitions do not prove it is mounted. Window actions use
`DesktopWindowRpc.listWindows` and `performAction`: send the returned
`nativeIncarnation` as `expectedIncarnation`. Dispatch is not post-state proof;
read back compositor state. Never blindly retry an unknown timeout outcome.

Launcher grid commands do not cover OmniSearch provider actions. Discover
`OmniSearchRpc.query`, `listProviders` and `executeAction` through RPC contracts;
use an observed result/provider/action identity and its returned payload, not
invented fields. Provider dispatch is not semantic success: verify the owning
app/window/domain state. Clipboard-copy responses still require real clipboard
confirmation; do not report success merely because a provider returned text.

Quick audio commands (`desktop.quick.audio.*`) require both exact controller
and active popup `{requestId,generation}`. Discover schemas; verification reads
backend state. Mute does not start capture. Input/output slider and mute parity
have installed evidence; category mutation and contention remain partial.

Agent popover: discover `desktop.agent.*` on `shell:system_overlay`; bind the
popup target. Verification covers preferences/windows, not recognition/rendering.
Phone policy never grants account access.

Widgets: built-in ones go on with `UserExtensionRpc.placeDesktopWidget`. Else search `desktop.widget` contracts; resolve `desktop`; read
`desktop.widgets.state` for widget/workspace IDs. Calendar verifies persistence;
Quick Links verifies native identity, not app readiness. Private content needs
targeted reads. Making a new widget or applet: `docs show agent.customize`.
