---
schemaVersion: 1
id: architecture/specs/text-editor-app-agent-control
title: Text Editor App Agent Control
description: Text Editor package component commands/state, privacy, real editor lifecycle and explicit qualification gaps.
guide: architecture
version: 0.2.0
created: 2026-10-03T23:46:53.571Z
updated: 2026-10-13T09:40:00.000Z
tags:
  - agent-control
  - built-in-apps
  - text-editor
links:
  - architecture/specs/built-in-app-agent-manifest
  - architecture/specs/calculator-app-agent-control
last_updated: 2026-10-14
maturity: preview
document_stage: draft
---

# Text Editor App Agent Control

## Package/control checkpoint (2026-10-14)

Current proof: 122 owning host tests pass, 24 field schemas match runtime, and
the full installed default/1000 workflow passes for controller
`e76b81a4-0b95-40f6-958a-11a70c33307b`, generation 1, after saved-tab restoration
and owned window/file/PTY cleanup. It covers 24 jobs, not human picker/overwrite
approval or release qualification. A slash-palette fixture bug was corrected:
Undo can restore an older literal slash; selecting a palette item consumes only
the current slash paragraph. Production rich-editing behavior was preserved.

Text Editor source/layout/root/model, bounded regex worker and Markdown codec,
linked Markdown and owning tests live in `apps/text-editor/`. The root's 22
command/2 state fields use the shared SDK executor; private Feature/Registry/AI
JSON files are removed. Existing jobs/test plans are preserved separately in
`tests/qualification.json`; migration does not imply release qualification.
Construct passive state before shared registration and initialize editor engines
before operational readiness. Menus/toolbars/hotkeys use that same execution path.

CodeMirror/Turndown vendors moved under the app and still load lazily. CodeMirror
is byte-identical; Turndown only gains a final newline. Notice/license material
travels with the app. Shared TipTap/marked, filesystem RPCs and TerminalSessionAccess/
panel/renderer/PTY infrastructure remain shared with their other consumers.
Use manifest-derived scoped sync, not the removed fixed Text Editor closure.

## Tab duplication and menu-independent history

Duplicate Tab shares `text-editor.tab.duplicate` with the existing context menu.
It targets an exact document ID and copies the current serialized buffer, not
the last saved file. The copy has a new ID, no path, source-code mode and is
unsaved when nonempty. Rich documents copy their checked Markdown/HTML source
instead of reparsing it into a potentially lossy rich document; the original
mode, path, saved baseline and content remain untouched. No filesystem write
occurs. Invalid/stale IDs, excessive document/tab size and serialization failure
are refused before creation. Verification compares the independent copied
buffer and original record against internal snapshots; results contain no text.

Undo/redo uses the callable history operations in the existing vendored
CodeMirror `historyKeymap` (and TipTap's existing commands), not synthetic key
events requiring editor focus. These are the same library operations as real
keyboard bindings, without remount/history reconstruction. Verification remains
an actual comparable document revision change, not an acknowledgement. See the
[CodeMirror history contract](https://codemirror.net/docs/ref/#commands.historyKeymap).
Installed menu-dismiss/Undo/Redo and duplication proof is pending until the
current source is deployed and its reusable live test passes.

The installed failure traced to a replaced `EditorView`, not a missing history
binding: unrelated appearance refreshes invoked the editor's unconditional
theme-remount handler. Track the dark/light mode actually mounted and ignore
appearance notifications when that mode is unchanged. This preserves the same
view/history through menu transitions without altering AppearanceManager or
other apps. Genuine dark/light theme changes retain the existing renderer update
behavior; history across an actual theme change is not claimed by this gate.

## Status

Qualification implementation, independently reviewed. **Installed scoped checks passed independently on default/953 and on a second test machine as UID 1000 on 2026-10-04**, including actual CodeMirror typing, Save-to-file readback, tabs, search/replace, rich block formatting, and inline stored-mark toggling. The ordered human queue and collapsed-selection verification fixes are deployed; their host regressions passed. This is a verified implementation checkpoint, not exhaustive app or release-image qualification.

Later accepted work, each with its own section below and installed proof on a test laptop (2026-10-13): agent regular expressions in a
worker, every rich toolbar block and inline format through save and read-back plus the Markdown codec round trip
the embedded terminal drawer's visibility and lifetime, create-only Save As and its
stage-typed failures. Still partial and not counted as passed: rich-editor typing combinations, horizontal-rule
persistence, alignment (human only), links, images and tables, syncing the drawer terminal's
working directory with the document folder (drawer input and output are host-proven, installed proof pending), the human picker and replacing Save As, and the whole app (no whole-app
qualification is claimed).

## Architecture

```text
Component command/state fields -> shared SDK executor -> TextEditorModel -> mounted editor/filesystem
```

The domain wraps the live editor window and **delegates** to the shell's existing find, append and save code (`findAgentText`, `appendAgentPlainText`, `saveAgentActiveDocument` and their verifiers), so there is one implementation. Toolbar buttons use `bindCommand`; menu items use `commandId`; the Save, Close Tab, next/previous-tab, rename and find/replace entry points are overridden to call `OsTextEditorApp.runCommand`. `ApplicationContract` is attached before the toolbar and menu exist. Shell-owned paths that cannot be overridden without recursion (tab-strip click selection, Ctrl+N) still call the base methods directly.

## Supported operations

| Command | Notes |
| :--- | :--- |
| `text-editor.document.new`, `.open {path}` | Open: absolute path, supported extension, <=5 MB, checked with `FileManagerRpc.getFileMetadata` first so a missing file never raises a modal. Never writes. |
| `document.save {filePath}` | Exact active path only; verified by reading the file back. |
| `text-editor.tab.select / rename / close` | Close refuses unsaved changes unless `discardChanges: true`; a human closing a dirty tab keeps the Save / Don't Save dialog. |
| `text-editor.mode.set {mode}` | Rich text only for `.md/.mdx/.html/.htm`; verified by the mounted engine. |
| `text-editor.append-plain-text {text}` | 1-8192 chars, literal. |
| `text-editor.find`, `.search.set-open`, `.search.options`, `.search.navigate`, `.search.replace` | Literal search; match case and whole word only; replace is source-code mode, current or all, literal replacement, verified against the expected buffer. |
| `text-editor.edit.undo / redo` | Verified by the buffer actually changing. |
| `text-editor.format.toggle` | bold, italic, underline, strike, code, codeBlock, h1-h3, lists, blockquote, hr; verified by document JSON change, or an actual inline stored-mark flip at a collapsed cursor. |

States: `text-editor.state` (tabs <=64, active tab, search summary, cursor, document size, terminal drawer flag; no text) and `text-editor.buffer {from?, length<=4096}` (explicit bounded slice of the live buffer).

## Privacy and security

Results and state never carry document text except `text-editor.buffer`. Undo/redo keep the previous text inside the domain, not in the result. The search query is not echoed (only its length). Regex search is not exposed (unbounded cost on a 1 MB buffer). Session restore stores unsaved text in browser localStorage (shared base, tracked separately).

## Fixed defects

E1 word wrap threw (`lineWrapping.reconfigure` does not exist); it now remounts the editor with the wrapping extension set and keeps text, selection and scroll (undo history is not preserved; a CodeMirror `Compartment` export would avoid that and is requested as a vendor-source expansion). E3 was a mistaken report: the vendored StarterKit includes Underline, so the toolbar button now uses the same `text-editor.format.toggle`. E4 the vendored bundle has no TextAlign extension, so the alignment buttons are disabled with an explanation instead of silently doing nothing.

## Test matrix

| Area | Evidence |
| :--- | :--- |
| Unit/shared | `tests/text-editor-agent-control.test.js` (18), `tests/text-editor-agent-find.test.js`, `tests/text-editor.test.js` |
| Domain | Open validation, search/replace/undo/format verification, silent-no-op replace caught |
| Persistence | Malformed persisted tab state falls back to one untitled tab |
| UI binding | Overrides route through the executor; static check that every UI `commandId` exists |
| Live | `scripts/test/text-editor-live-contract.mjs`: PASSED on a test machine as UID 1000. Refuses (blocked, never passed) when the user already has an editor open; owns one window by `windowInstanceId`; snapshots the editor's saved-tabs storage through a throwaway same-origin window and a recovery file before launching it; runs the semantic commands, then real clicks/typing/keys on the toolbar, find/replace panel and tab strip read back from state, buffer and the owning file RPC; checks that a closed window's controller no longer answers; restores the storage exactly and prints passing evidence only after every cleanup step |
| Lifecycle/error | `STALE_TARGET`, `TARGET_NOT_READY`, `TARGET_NOT_FOUND`, listener disposal |

## Explicit gaps

Typing into the CodeMirror surface is exercised live through the browser's own input path (`execCommand('insertText')` on the focused `.cm-content`): the text reaches the buffer, makes the tab dirty without touching the file, and the Save button then writes it. Typing into the rich-text (TipTap) surface is not exercised.


The human file picker and replacing Save As are human-only. Regular-expression matching and the terminal drawer's
visibility and lifetime are agent commands since 2026-10-13 (below); typing into or reading the drawer terminal is not. Save As has a create-only semantic command `text-editor.document.save-as { filePath }` (absolute path, supported extension, `FileManagerRpc.writeFileVerified` with `createOnly`, content read back before the tab is bound); replacing an existing file still needs the human picker. Inventory: 19 jobs, one per Feature command, with the human-only items listed as unsupported. E2 (modal on failed open in the base) and E5 (restore storage) are shared-base tasks. TextAlign needs a vendor-bundle rebuild. E6 (fixed on host): `OsTextEditorApp.runCommand` used to give up on a busy contract after 3 s and drop the human action with only a log line; human actions are now serialized through an ordered promise queue that waits up to 25 s (mock-timer regression fails on the old code). **F1 (fixed on host):** `text-editor.format.toggle` with an inline format (bold, italic, underline, strike, code) on a collapsed cursor only flips the stored marks, so the document JSON does not change and the verifier used to fail. The verifier now accepts a flipped `editor.isActive(mark)` for a collapsed cursor with an inline mark (evidence: `jsonChanged`, `storedMarkFlipped`, `collapsedSelection`, `activeBefore`, `activeAfter`); a real selection and every block format (h1-h3, lists, quote, hr, code block) still require the document to change, an editor that cannot report its active state cannot prove a collapsed-cursor effect, and a toggle that does nothing still fails. The live script asserts the evidence for bold on and off.

## Save As

There is one Save As executor, `TextEditorModel.saveDocumentAs`. The agent command is create-only; the human picker
path asks for explicit confirmation when the chosen file exists (previously it replaced it silently) and then calls the
same executor with an internal replace flag that the agent schema does not expose. After the write and again after the
read-back the same tab object must still be current and listed; a switched or replaced tab is never rebound
(`STALE_TARGET`, the written file is kept), and an edit made while the RPCs ran is preserved as unsaved (the path is bound,
`originalContent` is the saved bytes, the tab stays dirty and verification does not pass). A second Save As while one
runs is refused (`COMMAND_BUSY`).

Explicit partial gaps (not human-only exemptions): rich typing breadth, horizontal-rule persistence, links, images and tables,
and installed proof of drawer input and output. Agent regex, the individual toolbar blocks and inline formats, and the
drawer's visibility and lifetime are installed-proven (their sections below) and are not listed here as unverified.

## Regular expressions: one bounded path for humans and agents

Regular-expression matching in the Text Editor never runs on the page thread. A JavaScript regex cannot be interrupted, so
one catastrophic pattern (`(a+)+$`) used to freeze the whole window for a human and would for an agent. The earlier idea of a
worker pre-check followed by the ordinary synchronous search is **not** a bound (a 1.4 s pattern still freezes the UI, and
every later re-evaluation or an edit during the await bypasses the proof), so it is not used.

**Design.**

1. *Worker-only evaluation.* `RegexSearchClient` owns one persistent worker per editor, created lazily and replaced after a
   timeout. The main thread only checks the pattern's length (1-128) and absence of NUL; it never builds or executes the
   pattern (the worker compiles it and reports `INVALID_PATTERN`). Literal queries are escaped and therefore linear by
   construction; they stay synchronous and are the only synchronous search path.
2. *Snapshot in, offsets out, both validated.* Before posting, a node snapshot must be a list of at most 20,000 `[safe integer position, string]` pairs with ascending, non-overlapping ranges and a bounded total length (an empty-node flood cannot bypass the text cap); a malformed snapshot is rejected and never reaches the worker. Every returned offset pair must be integers inside the snapshot (inside ONE node for rich tabs), ascending and non-overlapping, at most 10,000, checked in one linear pass; anything else is `REGEX_SANDBOX_FAILED`, is never applied, and the worker that produced it is discarded. A `post` that throws discards the worker at once, and a Worker constructor that throws revokes its Blob URL. Details: The request carries the tab id, a code tab's text (at most 1,000,000 characters) or a rich
   tab's list of `[position, text]` text nodes, the pattern source and flags. The worker returns `[from, length]` offsets only
   (at most 10,000, zero-length matches advance). Time bound 1500 ms; at the bound the worker is terminated and the request
   fails with `REGEX_TIMEOUT`. A newer request supersedes an older one (`SEARCH_SUPERSEDED`).
3. *Revision binding.* Every result is bound to `{ tabId, epoch, document }` where `document` is the identity of the
   immutable CodeMirror or ProseMirror document object, which changes on any edit. Offsets are applied to `searchMatches`
   only if all three still match; otherwise they are dropped and a fresh search is requested. Nothing stale is applied.
4. *Consumers read validated offsets; they never recompute.* Replace-current and replace-all in regex mode use the stored
   matches only while their revision is the current one; otherwise they refuse with "results are out of date" and request a
   new search. The agent `text-editor.search.replace`, `verifyAgentFind` and `text-editor.search.options` use the same
   stored result and the same epoch; there is no agent-only runner. A refused pattern restores the previous search state.
5. *Same limits and visible failures for humans.* Typing in regex mode is debounced (150 ms) and cancelled by epoch. The match
   count label shows `Searching…`, `Invalid pattern`, `Pattern too slow`, `Too many matches` or `Document too large` instead
   of a silent zero. With no worker the toggle reports regex unavailable; there is no unbounded fallback.
6. *Replacement stays literal* exactly as the human Replace box (`$&`, `$1` are inserted verbatim); only matching may be a
   regular expression. Rich-text tabs match per text node, which the worker does from the node list.

`text-editor.find { query, regex }` and `text-editor.search.options { useRegex }` are the agent surface (no new command ids).
State exposes `search.useRegex`, `search.phase` (`idle`, `searching`, `ready`, `error`) and `search.errorCode`. Typed errors:
`INVALID_PATTERN`, `REGEX_TIMEOUT`, `SEARCH_TOO_BROAD`, `REGEX_SANDBOX_UNAVAILABLE`, `REGEX_SANDBOX_FAILED`, `STALE_TARGET`.
Tests: `tests/text-editor-regex.test.js` (client: persistence, supersede, timeout recreation, node offsets) and
`tests/text-editor-agent-control.test.js` (app and domain with a real worker thread: catastrophic pattern leaves the event
loop responsive, stale drop, edit and tab switch during a search, human typing path, refusal restores state, literal replace).
Installed proof (test laptop, 2026-10-13, `just test-text-editor-live <instance> 1000`): the Blob worker is created by the installed
WebKitGTK; agent find with `regex` matches both words and reports `useRegex`/`ready`; an invalid pattern is
`INVALID_PATTERN` with the search state byte-identical afterwards; a catastrophic pattern is `REGEX_TIMEOUT` inside the bound
and the window answers immediately after; the replacement is literal and undo restores the buffer; the human regex toggle
and typing path reach `ready` with two matches, then the `error` phase with `REGEX_TIMEOUT` for the slow pattern while the
buffer stays intact. Engine finding: the installed JavaScriptCore does not take unbounded time on the textbook `(a+)+$`
(0.5 s on 40 characters, `(a*)*$` 1.8 s, `(.*a){12}$` 2.9 s on 30), so the live proof uses `(.*a){12}$`; slow patterns are
still seconds of page-thread freeze, which is why they run in the worker.

## Undo and redo are verified by document structure (found live on a test laptop 2026-10-13)

`text-editor.edit.undo` and `redo` used to compare the buffer's plain text before and after. In a rich-text tab bold, a heading
or a list changes no character, so a correct undo of a formatting-only edit was reported `VERIFICATION_FAILED`. The command
now records the editor's own immutable document (CodeMirror `Text` or ProseMirror `Node`, both comparable with `eq`) before it
acts and requires the document after to be structurally different. There is deliberately **no fallback to plain text**: an
editor that cannot give a comparable document fails `REVISION_UNAVAILABLE` before the undo is triggered, so no effect is ever
produced without a way to prove it. The document reference stays internal; results carry no document. A real no-op still
fails `VERIFICATION_FAILED`.

## Markdown save keeps strike-through and underline

A rich-text `.md`/`.mdx` tab used to serialise through a private `new Turndown()`, which has no rule for `del`, `s`, `strike`
or `u`: the marks were written as plain text and the save reported clean while the file had lost them (found by the live
toolbar phase). One codec, `core/MarkdownCodec.js`, now serves the three call sites (`serializeEditorState`, live dirty
tracking in `_onRichChanged`, and mounting a Markdown tab):

- strike-through (`del`, `s`, `strike`) is written as GFM `~~text~~`; underline as inline `<u>text</u>` (valid Markdown inline
  HTML that marked passes through and TipTap parses back). Everything else keeps the Turndown defaults.
- A strict save runs `inspectFormattingRoundTrip`, a **bounded diagnostic, not a proof of equality**: the editor HTML and the HTML
  the produced Markdown parses back to are reduced to visible characters with their marks (bold, italic, underline, strike,
  code) and block kind (heading 1-6, bullet/ordered list, blockquote, code block, rule) and compared character by character. A
  difference in a modelled mark or block kind throws `SAVE_WOULD_LOSE_FORMATTING` before any write. It does not compare
  paragraph structure, links, images, tables or alignment; unmodelled tags are listed as `unverifiedTags`, never as preserved.
  The error names kinds and character indexes only, never document text.
- **Bounds, all checked before any diagnostic work and failing typed:** editor HTML and Markdown at most 2,000,000 characters each,
  at most 200,000 tags per document, at most 64 levels of nesting, and a round trip that expands past them is refused too. A
  rich-text Markdown document past a bound cannot be verified, so a strict save of it fails `SAVE_FORMATTING_UNVERIFIABLE` rather
  than being written unverified (save it from source-code mode, where the file is written as typed). Comparison streams over the
  runs with one reusable cursor per document and allocates nothing per character; errors never contain document text.
- HTML and code-mode tabs do not use the codec. Rich save still drops the file's final newline (recorded, unchanged).
- Tests: `tests/text-editor-markdown-codec.test.js` proves the wiring with injected fakes (the host has no DOM) and the diagnostic
  on plain HTML including a mark masked by another surviving mark. The real Turndown and marked behavior is proven by the
  live toolbar phase: strike and underline on a selection, save, file read, close, reopen, rich mode, the editor's own document
  read through the controller, save again as a fixed point.

### Installed proof of the Markdown codec and toolbar (test laptop, 2026-10-13, `just test-text-editor-live <instance> 1000`)

Persisted through the real markdown save and read back through the owning file RPC (Turndown defaults, unchanged): h1 `plain line`
+ `==========`, h2 `----------`, h3 `### plain line`, bullet `*   plain line`, ordered `1.  plain line`, blockquote `> plain line`,
code block four-space indent; bold `**plain**`, italic `_plain_`, inline code backticks, **strike-through `~~plain~~` and underline
`<u>plain</u>`**. Every block format round-trips to the exact baseline file when toggled off. Strike and underline on two
selections give `~~plain~~ <u>line</u>`; closing and reopening the file in rich mode shows `s`/`del` and `u` in the editor's own
document, and saving again is a fixed point; removing the marks restores the plain file. The real toolbar Bold button reaches
the same persisted `**plain**`. Format-only undo and redo verify structurally. Not covered: horizontal-rule
persistence, alignment, links, images, tables, paragraph structure (the diagnostic does not compare them), and over-limit
documents (typed refusal, host-tested).

## Embedded terminal drawer: visibility and lifetime

Scope of this slice is **visibility and lifetime**, not terminal work automation.

**Found live on a test laptop (2026-10-13).** The drawer (Ctrl+`, toolbar button) mounts a `TerminalPanel` that created a PTY with the user's
`keep-until-logout` setting; closing the editor window only detached it. A baseline of 0 PTYs became 1 after the drawer opened and
stayed 1 after the window closed: every editor window that opened the drawer leaked a shell until logout and showed up as a stray
tab in the Terminal app. Reading the panel also showed that, unconfigured, it adopted every existing Terminal session, restored the
Terminal app's saved descriptors, and wrote its own tab order and selected tab into the Terminal app's restore file.

**Contract.**

- The drawer mounts the panel with `embedded: true`. An embedded panel never lists, adopts or restores other sessions and never
  writes the restore order: it creates exactly one session of its own with `closeBehavior: "terminate-on-close"`. Sessions of the
  Terminal app, adopted or not, are untouched.
- Hiding the drawer keeps its shell for the life of the window (as before). Destroying the panel closes its OWN sessions by exact id
  through `TerminalRpc.closeSession`; the result of that close is reported by the Terminal close scopes, so a closed session is not a claim
  that descendant jobs ended.
- `text-editor.terminal.set-open { open }` and the toolbar button / Ctrl+` share one executor. Verification is the bounded state
  `terminal: { open, ready, sessionCount }` equal to the request and, when opening, at least one session that the owning PTY service
  lists for this window **as not exited** (the list keeps records of exited sessions, so presence alone proves nothing). State carries
  no session id, title or output. The public description says the session is closed with the window and never that its shell or
  descendant jobs ended.
- Repeated toggles are serialised; a panel whose creation finishes after the window was destroyed is destroyed at once with its
  sessions; an initialisation failure leaves the drawer closed with no panel (`TERMINAL_UNAVAILABLE`).
- **Creation failures never leak a shell.** An embedded panel tracks the exact id of each session the moment `createSession`
  returns. If the owner is destroyed while the create is pending, attach fails, or the surface connect fails, that shell is
  closed by its id, the half-started tab is removed from the panel, nothing is attached, connected or written to the saved
  order afterwards, and the error carries `cleanup: { ok, sessionId, code? }`: a failed close is reported, never silently
  claimed. The id stays known to the panel so destroying it retries the close. Normal panels are unchanged.
- The drawer's working directory is unchanged (the user's home). Working-directory sync is a product behavior and is not part of
  this slice.

### Installed proof of the drawer lifetime (test laptop, 2026-10-13, `just test-text-editor-live <instance> 1000`)

Baseline PTY ids recorded before launch; `text-editor.terminal.set-open { open: true }` verified against the owning PTY service and
created exactly one session with `closeBehavior: terminate-on-close`; repeating the command, hiding and showing never created a
second shell; the real toolbar button hid and showed the drawer through the same executor with no extra session; after the owned
editor window closed the PTY list equalled the baseline (a leak would be closed by exact id and still fail the run). Not covered:
typing into or reading the embedded terminal, working-directory sync, a drawer shell's descendant jobs (the close reports the
helper-observed shell state and `descendants: not-verified`).

## Save As failures are stage-specific and typed

Measured on host (2026-10-13): a Save As whose parent chain contains a FILE surfaced the raw `mkdir` `EEXIST` with the absolute
path, and the editor's text heuristic then reported it as `TARGET_EXISTS` ("the target already exists"); an over-long destination
name failed with an `ENAMETOOLONG` whose message carried the internal `.appmage-create-<uuid>` temporary path.

`FileManagerRpc.publishNewVerifiedFile` (create-only write) now reports each stage with its own code and a message that contains
no path and no temporary name:

| Stage | Cause | Code |
| --- | --- | --- |
| parent chain | a component is a file (`EEXIST`/`ENOTDIR`) | `PARENT_NOT_DIRECTORY` |
| parent chain or temp file | permission denied | `PARENT_NOT_WRITABLE` |
| parent chain or temp file | read-only file system | `READ_ONLY_FILESYSTEM` |
| temp file | no space left | `NO_SPACE` |
| any | file name or path over the limit (`ENAMETOOLONG`) | `NAME_TOO_LONG` |
| publish | destination exists (file, folder or link; `EEXIST` at this stage only) | `FILE_EXISTS` (unchanged) |
| publish | the file system has no hard links (`EPERM`/`ENOTSUP`) | `PUBLISH_UNSUPPORTED` |
| after publish | temporary entry not removed | `PUBLISHED_CLEANUP_FAILED` (`published: true`) |
| after publish | parent directory sync failed | `PUBLISHED_NOT_DURABLE` (`published: true`) |
| temp file | the private temporary name already exists (`EEXIST`) | `CREATE_FAILED` (never `FILE_EXISTS`) |
| content write | any other failure | `WRITE_FAILED` |
| anything else | | `CREATE_FAILED` |

Unchanged on purpose: created files stay 0600, implicit parent folders are still created 0700 and left in place when a later
stage fails, and there is no hard-link fallback. These are documented behaviors, not changed by this task.

`OsTextEditorApp.saveAgentDocumentAs` maps by explicit code only: only `FILE_EXISTS` is `TARGET_EXISTS` (a raw `EEXIST` is NOT a
destination collision and is `SAVE_FAILED`); the stage codes above pass through; anything else is `SAVE_FAILED`. The shown text is a
fixed editor-owned table keyed by code, never the incoming message (another layer may have put a path in it). It no longer
inspects message text.

Failure behavior after publication is unchanged: a failing temporary cleanup or parent-directory sync still fails the operation, and
no success (and no clean tab) is ever reported for it. Such a failure is typed `PUBLISHED_CLEANUP_FAILED` or
`PUBLISHED_NOT_DURABLE` and carries `published: true`, so the caller can say the file exists but the save is not confirmed; the
tab stays unbound and dirty. A cleanup error never masks the primary failure. The "no path, no temporary name" claim covers the
typed failures above.

## Drawer input and output

Status: implemented and host-proven 2026-10-13 (`text-editor.terminal.send-input`, `text-editor.terminal.read-output`, `TerminalDomain.readOutput`); installed proof on a test laptop is pending its own admitted run. `text-editor.terminal.set-open` now also returns `sessionIds`, which are not part of state.

The embedded drawer already has a visibility command (`text-editor.terminal.set-open`). This change adds the two jobs that
were explicitly missing, as two separate commands so that reading is opt-in and never part of any default state, event or log:

| Command | Effect | Output returned |
| --- | --- | --- |
| `text-editor.terminal.send-input { sessionId, text, enter?, confirm }` | Runs printable text in the drawer's own shell as the user (arbitrary execution, no elevation) | Admission only: `{ sessionId, characters, entered, accepted }` |
| `text-editor.terminal.read-output { sessionId, maxBytes? }` | Reads a bounded recent tail of that session's scrollback | `{ sessionId, output, outputBytes, truncated, exited, exitCode, outputRevision }` |

Rules, all shared with the Terminal app rather than re-implemented:

- **One input policy.** `send-input` is `TerminalDomain.sendInput` unchanged: `confirm: true` after the user approves, at most 1024
  printable characters, no control characters, one terminating Enter only through `enter`. The editor builds a `TerminalDomain`
  over its own drawer panel for the call and disposes it; there is no second validator.
- **One read primitive.** `TerminalDomain.readOutput` is new and is the only place the owned `TerminalRpc.readOutputSnapshot` is
  called for this purpose. `maxBytes` is 256-8192 (default 2048). The output is the raw tail and may contain ANSI escapes and
  private data; it is returned only to the caller of this command, and is never copied into state, events, evidence, logs or
  documents.
- **Exact session.** `sessionId` is required and must be one of the sessions this window's drawer owns (the ids are returned by
  `text-editor.terminal.set-open`). The user's Terminal app sessions are never addressable: `TARGET_NOT_FOUND`.
- **Guards before and after every await.** The drawer must be open and ready (`TARGET_NOT_READY`), the panel must still be the
  window's current one and not destroyed (`STALE_TARGET`), the session must still be owned by it, and the PTY service must not
  report it exited (`SESSION_EXITED`). The same guards are re-checked after the RPC returns, so a window closed or a drawer
  replaced during the call is `STALE_TARGET`, never a success.
- **Every await is guarded.** The shared domain's liveness test is: same panel, not destroyed, drawer still open, and the exact
  session still a member. It runs before the PTY-service lookup, before the write and after it. Hiding, replacing or closing the
  drawer during the lookup sends NO input (`STALE_TARGET`); during the write or the read it is `STALE_TARGET`, and a write that
  already happened says so with `admitted: true` on the error.
- **Backend output is validated, not coerced.** `readOutput` refuses (`BACKEND_RESPONSE_INVALID`) a wrong session, non-text
  output, more bytes than requested, an `outputBytes` that differs from the UTF-8 length of the text, missing flags, a non-integer
  exit code or revision. The retained tail of an exited shell may be read and reports `exited: true`; input to it is refused.
- **Human parity is proven live.** The installed run types into the drawer's real xterm helper textarea, presses Enter through
  the shared key operation and observes the shell's answer through `read-output`; the semantic sentinel alone is not claimed as
  human input coverage.
- **Admission is not shell success.** The verification of `send-input` is that the owned session accepted the bytes and is still
  listed and not exited; it never claims the command ran, finished or succeeded. Completion is read through `read-output`.
- **Unchanged and out of scope:** working directory sync with the document folder, clipboard (still user-gated in the Terminal
  app), profiles and renderer settings, typing into the rich editor.

## Rich typing and horizontal rule audit (2026-10-13)

Installed on a test laptop by `just test-text-editor-live <instance> 1000 rich-audit` (only this phase runs; same setup and cleanup as the full
contract). No production source changed: the audit found no defect.

- **Horizontal rule:** `text-editor.format.toggle { format: "hr" }` inserts a rule (it inserts each time; it is not a toggle, undo
  removes it). It persists as `plain line` + blank line + `* * *`, undo restores the original file, redo restores the rule, and a
  closed and reopened tab shows exactly one `<hr>`.
- **Typing:** insertText on the single visible ProseMirror surface reaches the document and the saved file; Enter makes a new
  paragraph; the heading and bullet input rules fire when the trigger is typed as a person types it (`##`, then a space, then
  text; `-`, then a space). One `insertText` carrying the whole `## text` string does NOT fire the rule and stays literal
  (and is saved escaped as `\## text`); that is how ProseMirror input rules behave, not an editor defect.
- **Serialisation facts, unchanged:** a level 2 heading is saved in Setext form (`text` over a dashed line), a list as
  `*   item`, and the final newline is still dropped on a rich save.
- **Not covered:** alignment and typing combinations beyond the above. Links are installed-proven in the `rich-guard` phase. Images, tables and task lists are protected rather than unsupported: their Markdown opens and saves in source-code mode with its bytes preserved; rich authoring of them is deferred (extensions and a vendor rebuild).

## Rich mode never silently destroys Markdown it cannot represent

Status: implemented and host-proven 2026-10-13 (`MarkdownCodec.richCompatibility`, `OsTextEditorApp.richModeCheck` and its mount and switch guards, `TextEditorDomain.setMode`; `tests/text-editor-rich-guard.test.js` fails on the old behavior); installed proof on a test laptop is pending its own admitted run (`rich-guard` live mode).

**Measured defect (test laptop, owned fixture):** a Markdown file holding an image and a table, opened in the rich editor, mounted
without them (the table cells collapsed into one paragraph) and a later save wrote the file without them and without any error.
The bundled editor is TipTap StarterKit only: it has no Image or Table node, and its parser drops what the schema lacks. The
existing `SAVE_WOULD_LOSE_FORMATTING` guard compares the editor's HTML after that parse, so it cannot see content lost at load.

**Rule.** Before a `.md` / `.mdx` document is mounted in rich mode, the shared codec checks the Markdown's own HTML for tags the
rich editor cannot represent: `img`, `picture`, `svg`, `video`, `audio`, `iframe`, `object`, `embed`, `table`, `thead`, `tbody`,
`tfoot`, `tr`, `th`, `td`, `caption`, `colgroup` and `input` (a task-list checkbox). Links are representable and are not blockers.
The check is bounded by the codec's existing limits and fails closed: a document past a bound is "not safe for rich mode".

| Entry | Behavior when a blocker is present |
| --- | --- |
| `text-editor.mode.set { mode: "wysiwyg" }` and the Rich Text button | typed `RICH_WOULD_LOSE_CONTENT`, the tab stays in code mode, nothing is remounted |
| Initial open of a rich-capable tab (the shared tab base picks rich) | the tab falls back to source-code mode with a visible notice; the file's bytes and the tab's content are untouched |
| Switching a tab that is already in code mode, after the user removed the blocker | allowed: the check runs on the live buffer |

The refusal and the notice name the kinds found (for example "table, image") and never include document text. Raw HTML files are handled
below.

Not changed: how a representable document is saved, the final-newline drop, and the existing save guard. A future Image and
Table extension with a vendor rebuild would shrink the blocker list; the list is the single place to change.

## HTML files are source-code only

Measured on a test laptop (owned fixture, record-only `html-audit` mode, 2026-10-13): an `.html` file opened in rich mode mounted only
its body text and links, and one edit plus a save rewrote the whole file to that fragment. The doctype, `html`/`head`/`body`,
`title`, `style`, `script`, every `class`/`id`/`style` attribute, images and tables were all lost, with no error, and links gained
`target` and `rel` attributes. The markdown guard does not apply because the HTML is not converted.

**Decision (conservative, until a complete allowlist exists):** `.html` and `.htm` files are source-code only, complete pages
and simple fragments alike. This is a deliberate behavior change; no allowlist is attempted because an incomplete one would
claim safety it does not have, and the link attributes the editor adds are not stripped.

- Initial open (including a restored session) mounts the source editor with the inline notice "Rich text is not available for
  HTML files ...", exactly like the Markdown fallback; the file's bytes and the tab's content are untouched.
- `text-editor.mode.set { mode: "wysiwyg" }` and the Rich Text button are refused `RICH_WOULD_LOSE_CONTENT` with the same notice.
- The source stays fully editable: a code-mode edit and save writes the original bytes plus the edit, and a reopen is source
  mode again.
- Markdown with links (and the rest of the representable set) is unchanged.

## Word wrap is a contract setting with human parity

Status: implemented and host-proven 2026-10-13; installed proof pending its admitted run (`word-wrap` live mode and the full
contract).

Word wrap was a human-only toolbar toggle with host proof only, and its first implementation remounted the editor, which reset
the undo history. It is now one shared setting that changes the mounted editor in place:

| Surface | Behavior |
| --- | --- |
| `text-editor.view.word-wrap { enabled }` | Sets wrapping explicitly and idempotently; verified against the mounted editor |
| Toolbar "Toggle Word Wrap" button | Runs the same command with `enabled` = the opposite of the current state |
| `text-editor.state` | Adds the bounded boolean `wordWrap` |

- **No remount.** The source editor is mounted once with `EditorView.contentAttributes.of(() => ...)`, a function-valued source of
  the exported `contentAttributes` facet (the attribute `EditorView.lineWrapping` itself sets), returning `cm-lineWrapping` when
  the app's flag is on. `OsTextEditorApp.setWordWrap(enabled)` flips the flag and dispatches an empty transaction: the SAME view
  re-evaluates the attributes and measures. No Compartment or StateEffect is needed (the vendored bundle does not export them) and
  nothing is rebuilt. Because a dispatch yields a new immutable state object, "the same state object" is not claimed; the same
  view, its history, the text, the main selection, the scroll position and the focus are.
- **Idempotent.** The value it already has changes nothing: no dispatch and no measure.
- **Refused where it does not apply.** With a rich tab active or no source editor mounted the setter refuses
  `CONTROL_NOT_ACTIONABLE` before touching the flag, the button state or anything else; there is no latent preference.
- **Checked, not assumed.** The command compares the buffer, the main selection and the dirty flag before and after and requires
  the editor view object to be the same. Verification requires the state, the result, the engine's `cm-lineWrapping` class and,
  where the engine can say it, the computed `white-space` (after the view measured) to agree. The setter waits for the measure and
  fails verification when it does not complete within 1.5 s.
- **Privacy.** Neither the command result nor the state carries document text.
- **Out of scope:** per-file persistence of the preference, and any change to rich mode.

## Closure inventory of visible operations (2026-10-13)

Read-only inventory of `OsTextEditorApp.js` and the shared `OsAppShellBase.js` after this stretch of work. **Fails** means a defect was found;
**lacks** means the control works through a shared binding and has no installed human click or no typed path.

| Class | Operations | Source |
| --- | --- | --- |
| Fails | None open. Fixed and installed-proven this stretch: regex freeze, strike/underline loss, drawer lifetime, Save As error classes, Markdown image/table loss, HTML loss, word-wrap undo reset | sections above |
| Supported, installed click evidence | Save (also Ctrl+S), Undo, Redo, Bold, Heading 1, Find toggle, Match case, Regex toggle, Replace All, Terminal toggle, Word wrap, tab close | `OsTextEditorApp.js` 207, 213-214, 218, 230, 264, 292, 295, 323, 266, 252; base 918 |
| Lacks click evidence (same `bindCommand` as an evidenced sibling) | Italic, Underline, Strike, Inline code, Code block, H2, H3, Bullet, Ordered, Blockquote, Horizontal rule buttons; Rich Text and Source Code buttons; Whole word, Previous, Next, search Close, Replace (current); tab select click; the plus new-tab button | 219-221, 225-226, 231-232, 236-237, 241-242, 257-258, 293, 301-302, 307, 322; base 1509 |
| Lacks key-event evidence | Ctrl+F, Ctrl+H, Ctrl+\` and the shared Ctrl+N/O/S/W/Tab/PageUp/PageDown/Shift+F/T set | 793-795; base 1209-1501 |
| Traced paths (corrected after review) | The plus button already runs `text-editor.document.new` (`OsTextEditorApp.enableAddTab`, 765-767). Find and Replace, from the menu and from Ctrl+F/Ctrl+H, call `openSearch`, which runs `text-editor.search.set-open` and then only moves focus to the replace input (776-780). Save runs `document.save` for a path-bound tab (an untitled tab opens the picker); Close Tab runs `text-editor.tab.close` for a clean tab and keeps the human Save/Don't Save dialog for a dirty one (752-756); next and previous tab run `text-editor.tab.select` (762). A menu wrapper that dispatches to one of these is not a separate job | 752-780; base 1509 |
| Outside the executor | Only two paths: Ctrl+N calls `newUntitledTab()` directly (base 1501), and the rich-mode slash palette (eight items: H1-H3, bullet, ordered, code block, blockquote, divider, 1007-1015) runs TipTap chains with no verification. Open File and Save As open the human picker by design (the overlay is tracked separately). Neither bypass is a failure: the Markdown save guard still protects the file | base 1501; 1007-1015 |
| Disabled or absent (not supported jobs) | Align Left/Center/Right are rendered disabled "(not available)" because the bundle has no TextAlign; rich image and table authoring has no control, and such documents are guarded to source mode | 246-248 |
| Drawer working directory | Visible operation: Toggle Terminal. Today the shell starts in the user's home and no label promises otherwise. Closing it would be one behavior: on a window's first open start in the active document's directory when it has a path, else home; no sync on tab switch; report the class not the path. Deferred enhancement, not a failure | 266; `_setTerminalOpen` |

The three recorded exclusions are unchanged: toolbar and typing breadth is, by this inventory, only disabled alignment, absent
rich image/table authoring and the unevidenced buttons above; the drawer is only the working directory; generic menu dispatch is
the closure entries above. An evidence-only closure that adds no feature is one targeted live pass that clicks each "lacks click
evidence" control once and presses the three search hotkeys through the shared key operation, asserting each command outcome.

## Ctrl+N and the slash palette use the shared executor

Status: implemented and host-proven 2026-10-13 (`_bindNewTabHotkey`, data-driven `_slashCommands`, `_slashApply` through `text-editor.format.toggle`; `tests/text-editor-entrypoints.test.js`); installed proof pending its admitted run (`controls` live mode).

The closure inventory found exactly two entry points that bypassed the contract executor. Both are rewired inside the app, with no
new command and no shared base or vendor change:

- **Ctrl+N.** The base registers the hotkey `oas-new` during `initialize` and calls `newUntitledTab()` directly.
  `OsTextEditorApp._bindNewTabHotkey()` runs as the last statement of `initialize` (after `super.initialize()`, only when
  `documentMode` is on): it unregisters the scoped `oas-new` and registers it again with the same default `Ctrl+N` and a callback
  that runs `text-editor.document.new`. Nothing else changes: `TextEditorDomain.newDocument` still calls the base
  `newUntitledTab`, which is not overridden, so startup, session restore and the last-tab-closed bootstrap paths are untouched
  and there is no recursion. A user's remapped binding is kept because registration reads the stored shortcut by the same id.
- **Slash palette.** The eight items (Heading 1-3, Bullet List, Ordered List, Code Block, Blockquote, Divider) are data with a
  format id (`h1`, `h2`, `h3`, `bulletList`, `orderedList`, `codeBlock`, `blockquote`, `hr`). Choosing one destroys the palette,
  removes the typed `/`, and runs `text-editor.format.toggle` with that id. The command ends in the same `toggleFormat` chains
  the toolbar uses, so headings, lists, code block and blockquote stay toggles and the divider stays an insertion; verification is
  the existing structural document change.
- **No silent loss, no stray write.** If the command fails, the typed `/` is restored at the start of its block instead of staying
  deleted, but only when the editor, the tab and the document are still exactly the ones the deletion produced: a switched tab, a
  replaced or destroyed editor, or an edit made meanwhile gets no restore.

**Target lock (review finding).** Human format work is queued behind other commands, and the command used to read whichever tab
was active when it ran. `text-editor.format.toggle` now takes an optional `tabId`: the toolbar buttons and the slash palette
capture the active tab when the action is enqueued and pass it unchanged through the queue; if another tab is active when the
command runs it fails `STALE_TARGET` before anything is touched and is never retargeted. Agents may omit it (unchanged behavior)
or pass the tab they read from state.

## Human-assisted replacing Save As (staged, not yet run)

The supported replacement path is the real "Save file" picker followed by the "Replace file" confirmation. Both are first-party
overlay surfaces that `os-cfg ui` cannot drive (their discovery is tracked separately), and the Replace answer is a destructive-action
approval that is never given programmatically. The live script therefore stages a person-assisted mode:

`just test-text-editor-live <instance> <uid> human-save-as` (exclusive test reservation, a person at the machine)

1. The harness refuses if the user already has a Text Editor open, owns one fresh editor window, snapshots the editor's saved tabs
   and writes a recovery file, exactly like every other mode.
2. It creates a synthetic folder with `replace-target.txt` holding `ORIGINAL-<token>`, opens an untitled tab and appends
   `EDITED-<token>` through the semantic commands, then clicks the real Save As button, which opens the picker.
3. It prints `HUMAN_ACTION_REQUIRED`, writes `/var/tmp/appmage-text-editor-human-save-as-ready`, and only observes for up to 300 s.
   The person chooses `replace-target.txt`, confirms, and presses Replace.
4. It passes only when the destination's bytes equal the editor's text, the tab is bound to that path and clean.
5. Ownership is established from the owned component's own `transients.handles` (request ids and generations only, read through
   `os-cfg ui eval` on the owned editor; `app.rootComponent` is null for this app, so the reader finds the single `OsTextEditorApp`
   instance in `app.layoutEngine.componentManager.componentInstances` and returns null if there is not exactly one): the window
   must hold none before the click and exactly one picker handle after it, or
   no person is asked. Cleanup closes only the exact handles (request id and generation) that window still holds, through
   `closeTransientSurface`, which is a cancel and never a confirmation; nothing is dismissed by lane or by component. If the
   handles cannot be read the modal is left open and reported as cleanup pending. The fixed ready marker is created exclusively
   (an existing one aborts the run untouched) and removed only while it holds this run's token. Then the owned window is closed,
   the saved tabs are restored and the synthetic folder and recovery file are removed. The user's own files are never touched.
   Queued modal entries of a closed source are not assumed to be purged (the service reconciles active modals only), which is
   why the handles are closed before the window.

The Cancel branch of the confirmation is covered on host (the human path confirms before replacing, and a refusal
writes nothing). Until a person runs this mode the replacing Save As is recorded as **human approval pending**.

## Inventory reconciliation proposal (2026-10-13)

Proposal only: no manifest, schema or status edit has been made. The three `unsupportedJobs` entries predate work that is now
installed-proven (full contract 372 outcomes, 24 jobs; `controls`, `rich-audit`, `rich-guard`, `word-wrap`).

| Entry | What is stale | Proposed reconciliation |
| --- | --- | --- |
| `rich-text-toolbar-and-typing-breadth` | "Not proven: alignment ... and typing combinations". Every toolbar format button, the mode buttons, the search panel buttons, the hotkeys, Ctrl+N and the slash palette now have an installed click or key event and run through the executor | Fold the proven slice into supported jobs (`toggle-format` human parity; add a `rich-slash-palette` job backed by `text-editor.format.toggle`). Record alignment (disabled, "(not available)", needs a vendor TextAlign rebuild) and rich authoring of images and tables (no control; Markdown is protected in source mode) as **deferred product capabilities**, not unsupported operations. "Typing combinations" is an input space, not an operation: remove it |
| `embedded-terminal-drawer` | "installed proof of input and output is pending". It is proven (xterm human parity, exact typed negatives) | The three drawer commands are already jobs (`toggle-terminal-drawer`, `drawer-send-input`, `drawer-read-output`). Record drawer working-directory sync as a **deferred enhancement** (nothing promises it). Clipboard, profiles and renderer are Terminal app jobs, qualified through the Terminal app, not editor jobs |
| `generic-menu-dispatch` | A dispatch wrapper is not a user job. The eleven menu entries map to typed commands: New Tab `document.new`, Save `document.save`, Close Tab `tab.close` (clean tab), Undo/Redo `edit.undo`/`edit.redo`, Find and Replace `search.set-open`, Save As `document.save-as` (create-only) | Remove the exclusion and keep the mapping table. The remaining non-typed entries are Open File and the replacing Save As, which are the human picker and Replace confirmation below |

**The actual remaining approval gap** is one operation: replacing Save As, that is the real "Save file" picker followed by the
"Replace file" confirmation (and choosing a file in the Open picker). Both are first-party overlay surfaces that `os-cfg ui`
cannot drive, and the Replace answer is a destructive-action approval that is never given programmatically. The create-only
semantic Save As, the typed refusals and the host proof of the confirm/cancel branches do not substitute for it. A staged
human-assisted mode exists (`human-save-as`) with exact-handle cleanup; it is recorded as **human approval pending** until a
person runs it.

A validator rule is needed for "deferred product capability" (a list outside `unsupportedJobs` that does not block per-job
qualification but is not an operation claim); that rule belongs to the review process.

## Enabled user-job audit against source, menus and shell (read-only, no source change)

Method: every enabled control reachable in the Text Editor window was enumerated from `OsTextEditorApp.js`, the shared `OsAppShellBase` (tab strip, tab context menu, tab search, application menu, hotkeys) and the slash palette, then matched to a manifest job and to retained evidence. Disabled or deferred controls are not enabled jobs and are not waived or claimed: the three alignment buttons are disabled while the vendored TipTap bundle has no TextAlign extension.

### Controls with a job and evidence

| Control | Job |
|---|---|
| New tab (`+`, Ctrl+N, menu), select tab, tab close button, rename (double-click) | new-document, select-tab, close-tab, rename-tab |
| Open (picker), Save (button, Ctrl+S), Save As (picker) | open-document, save-path-bound-tab, save-as-new-file; the pickers and replace confirmation are native human gates |
| Undo, Redo | undo, redo |
| Rich Text / Source Code mode buttons | set-mode |
| Bold, Italic, Underline, Strike, Inline Code, Code Block, H1-H3, lists, Blockquote, Horizontal Rule, slash palette | toggle-format |
| Word wrap | set-word-wrap |
| Find panel: open, options, next/previous, close, replace current, replace all, regex | toggle-find-panel, set-search-options, navigate-matches, replace-matches, find-in-active-document, regex-find-replace |
| Terminal drawer toggle, input, output | toggle-terminal-drawer, drawer-send-input, drawer-read-output |

### Findings that are not covered and not waived

1. Duplicate Tab is visible and enabled in the tab context menu but has no effect in the Text Editor: `OsAppShellBase.showTabContextMenu` emits `tab-duplicate-requested` and calls `duplicateTab`, and only `OsBrowserApp` implements either. A dead enabled control. Decision needed: hide it for this app or implement duplication as a job; neither has been done.
2. Pin / Unpin Tab is an enabled shell control with no command and no job. It changes the tab strip (the close button disappears, the tab is exempt from Close Other Tabs) and is not exposed to the agent.
3. Close Other Tabs and Close Tabs to Right are enabled shell controls that call `closeTab` per tab with no job. Each clean tab closes through `text-editor.tab.close`; each dirty tab raises the native Save / Don't Save / Cancel dialog in sequence, which is a human gate.
4. Human-binding evidence is missing for: Ctrl+S, Ctrl+W, Ctrl+T, Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+PageUp/PageDown, Ctrl+Shift+F (tab search) and tab strip keyboard navigation; the rendered application menu rows (New Tab, Open File, Save, Save As, Close Tab, Undo, Redo, Find, Replace) and the tab context menu rows. The commands behind them are verified; only the binding clicks and key events are not artifacted.
5. The status bar encoding label and mode label are read-only text, not controls.

### Native human gates (audited separately)

Open picker, Save As picker (cancel proven by `picker-audit`), replacing Save As and Replace confirmation (staged `human-save-as`), and the unsaved-tab close dialog (Save / Don't Save / Cancel). The agent path for closing a dirty tab is the explicit `discardChanges` input of `text-editor.tab.close`.

### Stale prose to correct

The manifest note that drawer input and output are installed-pending is out of date (accepted), and the note that alignment is human-only describes controls that are currently disabled.
