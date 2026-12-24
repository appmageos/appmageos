---
title: File Manager App
description: Specification for the AppMageOS built-in File Manager, VFS, and File Dialogs.
status: active
date: 2026-06-25
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
document_stage: implemented-partial
---

# File Manager App Design Specification

## Current implementation and agent contract

The present Files app uses `OsFileManagerApp` and typed `FileManagerRpc`, not
the proposed `window.AppMageFS` bridge described below. Treat later sections
as design intent where they disagree with source. The generated Files contract
derives RPCs from `FileManagerRpc` and component-owned live commands that
locks the exact tab/path/listing generation; app route is only the entrypoint.
For durable same-user project files, an authorized agent may edit directly
and read back the result. Typed verified binary writes use
`writeFileVerified` followed by `getFileDigest`; a successful Files address-bar
change or generic RPC dispatch is not a postcondition.

`createDirectory` and `createFile` take an existing parent plus one basename,
not a relative path. Their runtime schema must reject separators, dot names,
control characters and oversized UTF-8 names, and creation must not overwrite
an existing entry even if another writer races the precheck. For deletion,
`trashPaths` is the recoverable preference; `deletePaths` is permanent and
needs an exact authorized target plus separate readback. Copy/move task
admission is not completed-file verification.

## 1. Architectural Overview & Component Structure

The Files package owns its root and private children under `apps/files/src/client/components/`, orchestrated by `OsFileManagerApp` extending `OsAppShellBase`. Generic resource-picker and desktop background-task components remain shared and are not Files-owned.

```text
OsFileManagerApp (extends OsAppShellBase)
├── OsAppChrome (horizontal menu, tabs, window drag space, controls)
└── FileManagerWorkspace
    ├── ResizablePanelLayout (Horizontal 3-column splits)
    │   ├── FileSidebar (Left Panel: Favorites, user shortcuts mapping to current user like Pictures, Documents, Downloads, Music, Trash)
    │   ├── FileBrowser (Center Workspace: Shares space for Folder/Icon, Grid, and Tree view modes)
    │   └── FilePreviewPanel (Right Panel: Live file preview)
    └── ResizablePanelLayout (Vertical split at bottom)
        ├── TerminalPanel (Embedded terminal session)
        └── FileStatusBar (Selection count, size, active tasks)
```

To maintain high responsiveness and follow the OS capability model:
1.  **Reads & Writes**: The implemented frontend calls `FileManagerRpc` for directory reads and file operations. The proposed `window.AppMageFS` bridge is not an installed agent capability.
2.  **Mutations & Operations**: Create, rename, trash and direct writes are typed RPCs; copy/move may be admitted as background tasks and must be followed through to completion.
3.  **Persistence**: Current Files view/tab/layout preferences use the bounded `appmage.files.config` and `appmage.files.lastPath` localStorage records, sanitized by `readFilesConfig`. This is not an invented OSConfigurationService category.
4.  **Search & Watcher Services**: The backend exposes endpoints for fast file searches and directory monitoring. `FileManagerService` manages real-time directory watches and handles searches.

---

## 2. Desktop UI & Navigation Interface

### A. First Panel: Favorites & Shortcuts
The left sidebar panel (`FileSidebar`) hosts:

*   **Desktop**: The current user's XDG Desktop directory is a first-class place alongside Home, Documents, Downloads, and media directories. Account creation and desktop-session initialization both idempotently create `~/Desktop`, covering new and pre-existing profiles.
*   **System Shortcuts**: Predefined links resolved relative to the current Unix user's home directory (e.g. `/home/<username>/` mapping to `Home`, `Documents`, `Downloads`, `Pictures`, `Music`, and `Trash`).
*   **User Bookmarks / Favorites**: Customizable bookmarks added by the user.

### B. Shared Browser Space & View Modes
The center pane (`FileBrowser`) displays the directory contents. Toggling the view mode changes how this workspace is rendered:
*   **Folder / Icon Mode**: Files and folders are represented as cards with high-fidelity Adwaita icon badges, supporting keyboard grid navigation and double-click to open.
*   **Grid View Mode**: A detailed structured table displaying directories and files. Shows filename, modification date (`modified`), item sizes, and the count of items inside subdirectories (`no of items inside`). Supports column sorting.
*   **Tree Mode**: Renders a hierarchical folder tree in the central workspace area. Clicking on a tree node expands it and highlights the active directory, displaying its contents next to or within the workspace.

### C. Navigation & Paths
*   **Breadcrumbs**: Path segments are represented as clickable buttons (e.g. `Home` > `Documents` > `Projects`).
*   **Typable Address Bar**: Clicking on the breadcrumb background transitions it to a typable text field. Users can type paths directly. Auto-complete suggests matches from matching subdirectory names.
*   **History & Navigation**: standard Back, Forward, and Up (Parent Folder) buttons.

### D. Context Menu & Actions
Right-clicking anywhere in the browser or sidebar triggers the `OsContextMenu` containing:
*   Open, Open in New Tab, Open in New Window, Open in Terminal.
*   Cut (Ctrl+X), Copy (Ctrl+C), Paste (Ctrl+V), Delete (Delete) / Trash.
*   Rename (F2).
*   Add to Favorites.
*   Show / Hide Hidden Files (Ctrl+H).
*   Properties.

---

## 3. Advanced Find & Fast Search Service

### Shared search checkpoint (installed core scenario passed)

Search uses the same component-owned `files.search.*` commands for human input and agents. Start
acknowledgement is admission only; `files.search.state` carries an exact search
ID, tab, folder, phase, result count, truncation and typed failure. Agents read
bounded result pages separately rather than loading content into general app
state. Completion must agree with the owning backend search record, not only a
spinner disappearing. State readers remain synchronous live snapshots; the
structured `files.search.inspect` command performs asynchronous backend readback.
Clear restores the folder listing; cancel addresses one
exact search ID. Changing tab/path or destroying the window retires old results.

RPC instances are request-scoped. Search ownership therefore belongs to the
authenticated transport connection ID in a shared backend helper, not an RPC
instance's map. Reconnect/disconnect cancels owned child handles and never adopts
another connection's search. Results are bounded by count, bytes and deadline;
partial/truncated results are explicit and not exhaustive success.

Native filename output uses `fd --print0`; content output uses ripgrep `--json`.
Both use an argument terminator, bounded schemas, no shell and explicit regex
semantics. Missing executables or non-success exit codes are typed failures,
not a fallback that silently changes regex/hidden-file semantics. Filename
case behavior remains ignore-case; content search remains case-sensitive.
Live inspection on a test laptop proved the old image omitted both tools. They are
now declared in `mkosi.conf` for the next authorized rebuild; Files-scoped sync
repairs older writable dev installations with only the two executable files
from the provenance-checked, dated Arch builder package snapshot. No guest
package database, rolling mirror, dependency upgrade or OS build is involved.
The pinned fd package also needs jemalloc: the development repair places this
missing allocator in `/usr/lib/appmage/file-search/lib` and exposes it only to
search child processes through `LD_LIBRARY_PATH`. It does not replace shared
guest libraries. Future image builds install ordinary declared package
dependencies. Executable version checks fail deployment if remaining guest
libraries are incompatible; do not work around that by upgrading them.
UTF-8 paths that cannot round-trip are
reported explicitly rather than silently addressing a different filename.

References: [fd options](https://github.com/sharkdp/fd/blob/master/doc/fd.1),
[ripgrep JSON printer](https://github.com/BurntSushi/ripgrep/blob/master/crates/printer/src/json.rs),
[Node child-process lifecycle](https://nodejs.org/api/child_process.html).

Evidence 2026-10-13: twelve focused search tests and the full Files /
owning-backend suite (87 tests) pass; ten scoped-sync tests pass. The test laptop
`just test-files-live <instance> 1000` scenario passed semantic filename/content search,
independent backend inspection, invalid regex, actual typed `text:` input and
Clear, settings restoration and owned cleanup. Controller
`c1b488b1-b624-4410-9224-3fdd38c2395d`, generation1. This is not whole-app or
release-image qualification: filter interaction breadth and installed active
cancellation remain partial, alongside archive/Open With/cloud/permissions/drawer
jobs. The inventory must keep these gaps rather than waive supported behavior.

To keep searching extremely fast and low-latency, the backend does not rely on heavy database syncing for search requests. Instead, it utilizes Rust-based native commands:

1.  **Fast Filename Search (Default)**:
    *   Uses **`fd`** (simple, fast directory walker) spawned as a child process on the server:
        ```bash
        fd --print0 --absolute-path --hidden --exclude .git --ignore-case -- <query> <directoryPath>
        ```
    *   This is highly optimized and returns results in milliseconds.
2.  **Deep Content Search (Look Inside Files)**:
    *   When the "Search Inside Files" option is selected, the server uses **`ripgrep` (`rg`)** to scan file contents:
        ```bash
        rg --json --no-config --hidden --glob "!.git" -- <query> <directoryPath>
        ```
    *   `rg` is widely recognized as the fastest text search utility.
3.  **Progressive Result Streaming**:
    *   The backend spawns `fd` or `rg` asynchronously. It listens to stdout and streams results chunk-by-chunk to the client over Socket.io as they are found.
    *   The client displays results progressively, allowing users to open files immediately without waiting for the full search to finish. The client can cancel the search at any time, which terminates the backend child process.

---

## 4. File Associations & External Application Opening

Double-clicking a file or choosing **Open** from the context menu handles launching the file based on system associations:

1.  **Built-In Associations**:
    *   Files with associated built-in components (e.g. `.txt`, `.md` open in `org.appmage.TextEditor`, folders open in `org.appmage.Files`) are routed to the built-in app launcher.
    *   The app registry initiates launch:
        ```javascript
        DesktopAppRegistryRpc.launchApp(appId, { filePath: targetFilePath });
        ```
2.  **External / Native Associations (Fallback)**:
    *   For files without a built-in component handler (e.g. `.pdf`, `.zip`, `.png`), the server spawns the standard system tool **`xdg-open`** via `OSProcessService`:
        ```bash
        xdg-open <filePath>
        ```
    *   This queries the user's mimeapps association registry (e.g. `~/.config/mimeapps.list`) and launches the default external app (like Firefox, Archive Manager, or Document Viewer) inside the active Wayland session.

---

## 5. Drag & Drop Architecture (Freedesktop & HTML5)

To support desktop-wide and cross-window file dragging, the File Manager integrates with the **freedesktop.org Drag and Drop specification** via WebKitGTK and Wayland data devices:

1.  **MIME Data Translation**:
    *   WebKitGTK automatically bridges HTML5 Drag and Drop events (`DataTransfer`) to GTK4's Wayland selection mechanisms.
    *   Files dragged from the `FileBrowser` populate the `text/uri-list` data type containing absolute file URIs (e.g., `file:///home/appmage/Documents/project.zip`).
2.  **HTML5 Event Bindings**:
    *   **Drag Start**: Handlers set:
        ```javascript
        event.dataTransfer.setData("text/uri-list", fileUris.join("\n"));
        event.dataTransfer.effectAllowed = "copyMove";
        ```
    *   **Drag Over**: Droppable zones (like folders or active workspace) accept matches by checking for `text/uri-list` formats and setting `event.preventDefault()` and `event.dataTransfer.dropEffect = "move"`.
    *   **Drop**: Handlers retrieve file paths from the URI list:
        ```javascript
        const uris = event.dataTransfer.getData("text/uri-list");
        const paths = uris.split("\n")
          .map(u => u.trim())
          .filter(u => u.startsWith("file://"))
          .map(u => decodeURIComponent(u.substring(7)));
        ```
3.  **Cross-App Interactions**:
    *   **File Manager to File Manager**: Dragging items between directories or tabs moves/copies them, spawning a backend `TaskRunner` job.
    *   **File Manager to Text Editor**: Dragging a text file onto the Text Editor window triggers the editor to load the file path into a new tab.
    *   **External Apps**: Dragging files from external Wayland apps (like the system terminal or native apps) into the File Manager is parsed identically, allowing seamless native file copy imports.

---

## 6. Resizable Column Workspace & Embedded Terminal

*   **Three-Column Pane**: The workspace has three columns separated by focusable, draggable split handles (`OsSplitHandle` with ARIA support):
    *   *Column 1 (Left Panel)*: Predefined user folders (Pictures, Documents, Downloads, Music, Trash) and bookmarks.
    *   *Column 2 (Center Workspace)*: Displays files and folders in Tree, Grid, or Folder view.
    *   *Column 3 (Right Panel - Live Preview)*: Auxiliary panel that shows a live preview for the selected file:
        - **WebKitGTK Previews**: Renders PDFs, images, and audio/video files directly using the browser engine. An SVG is shown through `<img>` (a picture: its scripts never run). An HTML file is shown from its text in an `<iframe sandbox="">` (`srcdoc`, no `allow-scripts`, no `allow-same-origin`, CSP `default-src 'none'` plus inline styles and `data:` images), never by pointing a frame at the same-origin stream URL. `/api/files/stream` answers with `Content-Security-Policy: sandbox …` and `X-Content-Type-Options: nosniff`, so a user file opened directly can never reach the OS (Files usage S2, FILES-PASS 2026-12-12).
        - **Markdown (with YAML Frontmatter)**: Dynamically parses and renders Markdown files using standard HTML tags, stripping or parsing optional YAML frontmatter into a clean metadata header block. The rendered HTML passes through the shared DOMPurify (scripts, event handlers, `javascript:` links, forms, frames and inline styles removed); without DOMPurify the markup is escaped, never inserted raw.
        - **Quick Actions**: Displays quick-launch action buttons directly in the preview header (e.g., "Open with Text Editor" for `.txt`/`.md`, "Edit Image" for images) referencing the file's designated editors.
        - **Unsupported Files**: Shows a clean fallback card (large type icon, name, MIME type, size) with an "Open in Associated Application" action button.
*   **Properties side panel**: A collapsible overlay or side dock on the far right displaying file properties, metadata, chmod permission toggles, and default application association overrides.
*   **Bottom Pane (Terminal)**: A vertical split handle exposes a collapsible terminal session at the bottom of the workspace. It embeds the `TerminalPanel` component directly, initialized at the current folder location on demand.
*   **Bottom Status Bar**: Displays selection count, size of selection, folder item counts, disk mount storage usage, and quick toggles for hidden files and the terminal panel.

## 6.1. Archive & Virtual Filesystem Support (Browsing Archives)

To enable seamless archiving and compressed folder traversal:
1.  **Archiving Actions**:
    *   Right-clicking files/folders exposes **"Compress..."** (compressing items into `.zip`, `.tar.gz`, or `.tar.xz`).
    *   Right-clicking archive files exposes **"Extract Here"** or **"Extract To..."** (decompressing archives to directories), executing as server-side async jobs tracked in the `TaskRunner`.
2.  **Virtual Archive Browsing**:
    *   Archive files (`.zip`, `.tar.gz`, `.tgz`, `.tar.xz`, `.tar.bz2`, `.tbz2`, `.tar`, `.7z`, `.rar`) are recognized as virtual directories. Double-clicking an archive or expanding it in the folder tree treats it as a folder.
    *   `FileManagerService` matches virtual paths containing an archive segment (e.g. `/home/appmage/docs.zip/folder/file.txt`) with an async walk (`findArchiveSegment`), then delegates to `VirtualArchiveStore` (`helpers/virtual-archive.js`).
    *   Everything about an archive comes from the out-of-process libarchive helper `/usr/lib/appmage/appmage-archive-entry.py` (`list` and `read`): argv only, no shell, no member-name patterns, no parsing of human listings. `list` reports one record per entry (raw name as base64, type, size, mtime, link flags, encryption) and the archive identity (dev, inode, size, mtime_ns, ctime_ns) read from the same descriptor it parsed. It is bounded by entry count, name bytes, output size and a deadline; a truncated listing is refused (`TOO_MANY_ENTRIES`), never cached as if complete.
    *   Names that cannot be represented safely (absolute, `..`, backslash, empty segment, invalid UTF-8, over-long) are counted as `unsupportedEntries` and are neither listed nor readable. Duplicate names are `ENTRY_AMBIGUOUS` and never silently resolved. Folders implied by member paths are synthesised.
    *   Only regular unencrypted members are read. Symlink and hardlink members are listed with their type and refused (`ENTRY_NOT_REGULAR`); the previous extractor wrote the link into a shared cache and served whatever it pointed at. `read` re-opens the archive, requires the same identity as the listing (`ARCHIVE_CHANGED` otherwise, one retry against a fresh listing), the exact index, raw name and a size within the member cap, writes with exclusive no-follow 0600 creation and re-checks the descriptor and the path after the read.
    *   Previewing or opening a member copies it into a user-private cache (`$XDG_RUNTIME_DIR/appmage-archive-preview`, else `~/.cache/...`) that is created 0700 and re-verified (real directory, owned by the session user, no group/other access) before every use. Cache names derive from the archive's identity and the entry index, never from a member name, so a replaced archive can never be served from an older entry. Reads of one member are single flight, and the cache is bounded by age and size.
    *   Process and resource rules: the helper runs at most two at a time; a deadline or output overflow kills it and the call rejects only after the exit is confirmed (`close`), otherwise `STOP_UNCONFIRMED` and its staging file is left alone; a result is trusted only as exactly one JSON line whose success agrees with the exit status. Every cache folder is verified (real directory, ours, 0700, inside the root) and every cached file (regular, ours, private, single link, exact size) before it is returned; a bad cached file is removed by name and re-extracted, a bad folder is `ARCHIVE_CACHE_UNSAFE`. The byte budget is reserved before extraction in one serialised decision, prune skips folders with an active read and fails with `ARCHIVE_CACHE_FULL` instead of overclaiming. Listings are schema-validated (negative or fractional sizes, unknown types or non-sequential indexes are `ARCHIVE_HELPER_FAILED`), an unconfirmed helper keeps its slot, byte reservation and cache folder (never pruned) until the process really exits, with later work failing as `HELPER_BUSY` instead of exceeding the helper or byte limits, the cache scan accounts only exact `<32 hex>` folders and `member*`/`.stage-*` files owned by the session user, reports anything else as `ARCHIVE_CACHE_UNSAFE` and never removes it, directory handles are closed with the same `ERR_DIR_CLOSED`-only tolerance as `measureTree`, the listing cache is LRU-bounded by archive count and entries, and a file that is also a folder prefix is a collision (`ENTRY_AMBIGUOUS`), never a navigable folder.
    *   Cache lifecycle: the preview cache lives on the session's tmpfs runtime directory (`/run/user/<uid>/appmage-archive-preview`), so it disappears with the session or a reboot; within a session entries are removed by age (24 h) and by the 4 GiB budget when a later read needs room, **not** when the source archive is deleted or replaced (a replaced archive simply has a new identity and a new folder). The retired `/tmp/appmage-archive-cache` may remain as an empty directory on machines that ran an older build; nothing uses it. Installed proof (test laptop, `scripts/test/files-live-contract.mjs`): listing through `FileManagerRpc.listDirectory` equals the Files app entries for the archive root and a nested folder, member bytes read through `FileManagerRpc.readFile` hash to the source digest, the cache folder is 0700 and the cached member 0600 owned by the session user, a symlink member is refused with its target never copied into the cache, a replaced archive is read instead of the older entry, and fixtures are removed by exact path. `FileManagerRpc.getFileDigest` hashes the identity-checked private cache copy of a virtual regular member: the member's declared size is checked against the 32 MiB bound before anything is extracted, links, folders and ambiguous members are refused (`FILE_DIGEST_UNAVAILABLE`), and the returned shape is the plain `{ sha256, size }`; `files.entry.read` with `digest: true` reports the same value. Cache access in that script is by derived identity only (archive path, dev, ino, size, mtime_ns, ctime_ns, entry index; `scripts/test/files-virtual-cache-lib.mjs`, host-tested in `tests/files-virtual-cache-lib.test.js`): no other cache folder is listed, read or removed. `just test-files-live <instance> <uid> virtual` runs only the virtual phases. Installed HTTP proof (session runtime socket): `Range: bytes=0-3` and `bytes=5-` on a virtual member return 206 with the exact `Content-Range` and bytes, the whole member hashes to the source digest, a missing member is 404, a symlink or folder member is 400, and a normal file still streams unchanged. Open With: `getAssociationsForFile` on a virtual member resolves `text/plain` with two registered apps, and `openFile` on a symlink member is refused with no app launched. Positive launch (installed proof on the test laptop; the member is a JSON file because the default app for `text/plain` on that image is Office, which has no editor-buffer proof here): `openFile` on a virtual `.json` member shows a Text Editor tab bound to the exact derived cache path, clean, active, with the member's bytes in the editor buffer; only what the launch created is closed (its own tab in a reused editor, restoring the exact prior tab set, or the editor window only when it did not exist before), and a refused symlink-member open must create no window. **Not covered**: Open With choosing a non-default app.
    *   Host tests: `tests/files-virtual-archive.test.js` (real helper, real archives) and `tests/root1/test_archive_entry.py`. Installed proof, the Open With path and the semantic Files commands for browsing are still a partial gap.

---

## 7. Centralized TaskRunner System

For operations that take time (large folder copy, moves, deletes, or trashing), AppMageOS implements a **centralized TaskRunner**:

1.  **Backend Task Lifecycle (`OSProcessService` / `FileManagerRpc`)**:
    *   When a copy/move is initiated, the server spawns a background job and generates an `operationId`.
    *   Tasks are tracked on the server: `status = "pending" | "running" | "paused" | "completed" | "failed" | "cancelled"`.
    *   The server broadcasts task progress updates (`{ operationId, progress, speed, remainingTime }`) over Socket.io.
2.  **Task Indicator & Global Panel Overlay**:
    *   A **global progress indicator icon** resides in the system's top panel menu next to the workspace switcher. It only appears when there are active/pending tasks.
    *   Clicking this icon displays an overlay popover with a task manager interface:
        *   Lists tasks chronologically (newest at the top).
        *   Shows progress bar, current speed, status message.
        *   Controls to **Pause/Resume** and **Cancel/Terminate** each task.
        *   Shows failure messages/logs for failed tasks.
        *   Option to "Clear Completed/History" manually.

---

## 8. Universal File Dialog Mode

When another application (like the Text Editor) requires a file/folder picker, it invokes the gateway/server dialog RPC. The system spawns the File Manager component in a restricted **dialog overlay window**:

```js
const selection = await window.AppMageDialog.request({
  action: "selectFile",
  params: {
    mode: "open-file" | "open-folder" | "save-file",
    multiSelect: true,
    filterGroups: [
      { label: "Text files", patterns: ["*.txt", "*.md"] },
      { label: "Web files", patterns: ["*.html", "*.css", "*.js"] }
    ],
    defaultFilterIndex: 0,
    allowAllFiles: true,
    defaultPath: "/home/appmage"
  }
});
```

*   **UI Constraints**: The chooser is a cached `resource_picker` component in the dedicated dialog layer's modal lane, not a private in-app backdrop. It has no terminal or workspace tabs and shows only places, breadcrumbs, filtered browser content, selection and action buttons.
*   **Selection and filters**: Open-file and open-folder support single or multiple selection. Each app configures labeled filter groups, the default group and whether `All files` is offered. Filters accept extension shorthands and bounded glob patterns (`*.png`, `report-??.pdf`, `**/*.md`); directories remain visible for navigation. Photos, Draw and Office restrict unsupported formats, while Text Editor intentionally permits an all-files view. Save mode remains single-target.
*   **Live storage places**: The sidebar obtains standard folders, Cloud Drives and mounted local/removable volumes from a single session-scoped backend query. Cloud Drive definitions are mapped only to the current UID's isolated mount. Readability is checked before navigation, duplicate mount paths are removed, and assigned-but-unavailable Cloud Drives remain visible but disabled.
*   **Return Value**: Single mode returns `path`; multiple mode additionally returns ordered `paths` and typed item descriptors. All apps inheriting `OsAppShellBase`—including Text Editor, Photos, Draw and Office—consume this one implementation.
*   **Authoritative selection validation**: The chooser does not trust editable
    labels, stale directory rows, symlink targets, or client-supplied item
    types. Immediately before returning, `FileManagerRpc` resolves every
    selected target to its canonical path, verifies that folder mode received
    readable/searchable directories and file mode received readable regular
    files, and verifies that Save targets have a writable/searchable canonical
    parent. Folder mode makes its selection field read-only; single click
    selects a directory while double click navigates into it. Pattern builders
    are a separate typed picker and never enter this filesystem path contract.

## 9. Component-owned agent contract

Canonical app authoring/usage guides live in the Files package's linked Markdown
at `subsystems/web-runtime/apps/files/docs/`. This document retains shared
filesystem/VFS/picker integration details; it is not another command registry.

`OsFileManagerApp` owns 25 plain-JavaScript `command()` fields and four `state()`
fields. Managed component initialization registers them after construction with
the shared ApplicationContract executor. Human bindings and agents use that one
executor. Real path validation, state and filesystem verification remain in
`FilesModel`; search identity/stream handling remains in `FilesSearchModel`.
No app-local Feature factory, CommandRegistry or AI-description JSON remains.

Static generation derives schemas/provenance without executing the app. Runtime
values stay live and bounded. Resolve the exact controller/generation, then tab,
folder and search identity as appropriate; ambiguity and stale targets fail.
State summaries omit file contents; explicit result readers are bounded and
content snippets require opt-in. Real-filesystem/task verification is retained.

The package owns its layout/root and six private child components, not shared
FileManager RPC/service, resource-picker, Tasks overlay or transfer/archive/PTY
infrastructure. Preference parsing uses `readFilesConfig` and preserves human
view/tab/menu behavior. Tests live in the package; shared backend suites remain
with their owning service. The optional `tests/qualification.json` is test-only.
Migration evidence does not promote every supported job or release qualification.

Refresh completion is bound to its starting tab/folder. A superseding
watch listing may complete refresh only when its newer load is ready for that
same identity; another tab/folder is STALE_TARGET, failure stays failure and the
wait is bounded. No write is retried by this read-completion check.

## Conflict policy, Trash and navigation commit

- **Backend conflict policy.** `FileManagerRpc.renameOrMove` and `restorePaths` take `onConflict: "refuse" | "replace"`
  (default `refuse`) and the owning backend enforces it; a client preflight is never the only guard. `moveEntry`
  (`FileManagerService.js`) uses the shared `publishEntry` helper (`renameat2(RENAME_NOREPLACE)`, `appmage-file-entry.py`) for files, symlinks and folders, so
  there is no check-then-rename window and no claim step; without that primitive files fall back to `link()`+`unlink()`
  and folders fail closed (`ATOMIC_MOVE_UNAVAILABLE`). Across devices only a single file or symlink moves: it is published
  under a temporary name in the destination folder, linked (refuse) or renamed (replace) into place, and the source is
  removed only while its identity is unchanged (`SOURCE_CHANGED` keeps it); a folder across devices is refused
  (`CROSS_DEVICE_DIRECTORY`) and never copied-and-deleted in this path. Symlinks are moved as links, never dereferenced.
- **Trash.** `trashPaths` claims a unique Trash name atomically through its `.trashinfo` (`open wx`), writes the original
  path percent-encoded per the Trash specification and returns a per-path `results` array (`SOURCE_MISSING`,
  `ALREADY_IN_TRASH`, ...). `restorePaths` accepts only items directly inside `Trash/files` (a look-alike sibling is not
  the Trash), fails closed on relative or unreadable metadata and reports `restored`/`code` per path.
- **Protected folders in the backend (FILES-PASS 2026-12-12).** `deletePaths` and `trashPaths` refuse the whole request
  with `PROTECTED_PATH`, before anything is touched, when any path is `/`, the home folder or a folder above it, a
  standard folder from `getUserDirectories`, or `Trash`, `Trash/files` or `Trash/info`. The Files contract's
  `guardDestructive` keeps its own earlier refusal; the backend guard is what holds for the Assistant's `os rpc call`
  and for other apps. Client group operations refresh the view first and then report `done of total` with the first
  failure (`FilesModel.partialError`); the paste/drop replace question is built from a fresh hidden-inclusive listing,
  and only the names it showed travel with `replace` (Files usage B1-B4).
- **Navigation commit.** The tab path, history entry, watcher and selection reset are committed only after the listing of
  that exact tab/load succeeded. A failed listing keeps the last good folder, its history and Forward entries; a failed
  Back/Forward step does not move the history index; a failure never touches another tab.
- **Not covered by this app's paths.** Copy and move through `TaskRunnerService.runCopyOrMoveTask` (coordinator
  owned) still overwrite existing targets without a policy; the contract refuses by its own preflight until that backend
  takes `onConflict`.

## Background copy and move

`TaskRunnerService.runCopyOrMoveTask(sources, destDir, isMove, { onConflict })` is a fully async worker
(`helpers/background-file-transfer.js`). Every source ends with its own result (`copied`, `moved`, `failed`,
`cancelled` or `copied-source-kept`) with a code, published as bounded `metadata.results` on the task. Publication is
always one atomic `publishEntry`: a same-device move publishes the source itself, copies and cross-device moves write a
complete hidden staging tree in the destination folder first, so a destination never shows a partial tree and `refuse`
never replaces. A cross-device source is removed only entry by entry from a before-copy manifest while each entry is
unchanged (never a recursive delete; `SOURCE_CHANGED` keeps it). Symlinks stay links, special files refuse their whole
source, copies into their own folder claim free "(Copy)" names, and cancel removes the staging and marks the rest
cancelled.

Transfer safety details: the worker identifies every source entry by device, inode, size and mtime, opens files with
`O_NOFOLLOW` and re-checks identity on the open descriptor, bounds each copy by the planned size, treats a write that
makes no progress as `WRITE_STALLED`, re-reads the whole source before publishing (a changed source is refused and
nothing is published) and surfaces `chmod`/`utimes` and staging-cleanup failures explicitly (`cleanup` on the result).
Before any source removal it also verifies there are no extra, missing or changed entries, so a kept source is fully
intact; an error after removal started is `copied-source-partially-removed` with the number removed. A destination that
is a symlinked alias of a folder inside the source is recognised through realpath (`MOVE_INTO_SELF`).
FAT, exFAT and FUSE file systems don't keep inode numbers. There the number is left out, and device, size and mtime
decide (`inodeNumbers()` in `helpers/open-places.js`). A new folder is private (0700) while it is filled and gets its
final mode when the worker leaves it.
A flush (`fsync`) failure fails the copy and cleans its staging. A same-device move is never reported as moved from the
syscall acknowledgement alone: a source and target that are hard links of one inode are refused (`SAME_FILE`) and the
source must be gone after publication (`SOURCE_NOT_REMOVED` otherwise).

Verification reads the owning task: `files.entry.transfer` and `files.entry.delete` keep the task id returned by
the request, read that exact task from `TaskRunnerRpc.listTasks` until it is terminal, and require `completed` with every
per-path result accepted (`copied`/`moved`, or `deleted`/`absent`) and no failed cleanup, before the destination digest and
source-absence checks. `failed`, `cancelled`, partial, cleanup-failed, missing and non-terminal tasks, and a different
task's result, all fail verification. `FileManagerRpc.deletePaths` records a per-path outcome (`deleted`, `absent`,
`failed` with a code, `cancelled`) confirmed by looking again after the removal.

## Archives

`files.archive.compress` and `files.archive.extract` are semantic commands over `FileManagerRpc.compressPaths` and
`extractArchive`. bsdtar runs as an owned child of the session (argv array, `--` before members, no shell, no transient
unit: `systemd-run --no-block` returned a launch acknowledgement, which earlier code mistook for completion). Completion is the
child's real exit; the cancel hook sets a latch, sends SIGTERM and then a bounded SIGKILL to that exact handle and
resolves only after the exit is confirmed (`STOP_UNCONFIRMED` otherwise), so nothing is cleaned up or published while it may
still be writing. The tool refuses to run as root or as a different user than the session's. A 10 minute deadline,
a 64 KiB stderr cap, 20 GiB and 200,000-entry work limits (measured on what is actually written, never by parsing
listing text) and a 256 top-level entry cap (`TOO_MANY_ENTRIES`, never truncated) bound every run.
The limit monitor runs single-flight (one pass after another, never overlapping) and fails closed: an unreadable limit
stops the tool with `MONITOR_FAILED`. Because a fast tool can finish between two passes, the output limits are measured
once more on the finished output before anything is published. `measureTree` reads folders with `opendir` entry by entry,
enforces the entry cap while reading names, and throws on any I/O failure instead of reporting a smaller tree. A completed iteration already closes the directory, and the installed Bun returns no promise from `close()` then (found live on the test laptop): only `ERR_DIR_CLOSED` is tolerated on close, any other failure is thrown. An `error`
event on a started child is not exit proof: only the confirmed `close` settles it. A cancelled producer leaves the task's
status to `TaskRunnerService.cancelTask`; setting it from the producer while the cancel hook is awaited makes `cancelTask`
throw `STALE_TARGET` (reproduced by `files-archive-worker.test.js`).

Commit boundary: after the confirmed tool exit and the final limit check, the producer synchronously rechecks the cancel
latch and retires the cancellation hook (`task.onCancel = null`, then `broadcastTasks()` so `cancellable` becomes false)
before the first `publishEntry`. A cancel admitted before that line sets the latch and prevents any publication; a cancel
afterwards is refused as not actionable by `cancelTask` instead of being acknowledged while entries land. Extract has one
boundary before its first publication, so every publication belongs to the commit phase. `files-archive-worker.test.js`
drives both sides through the real `TaskRunnerService.cancelTask` with a delayed commit hook and a delayed publication.

Compress writes under a hidden temporary name and publishes atomically with `publishEntry`, refusing an existing archive
unless `replace` is explicit. Extract extracts with `--no-same-owner` into a hidden staging folder in the target and, after
the confirmed exit, publishes every top-level entry with the conflict policy (refuse by default); a collision fails that
entry and nothing is merged. Per-path results (`created`, `extracted`, `failed`, `cancelled`) are on the task and cleanup
failures are explicit (`cleanup.ok: false`). Verification reads the exact owning task, then the archive listing
(compress) or every top-level entry in the target (extract). Open With and file associations remain an explicit partial
gap: the launch result proves dispatch, not that the chosen application displayed the file.

## Final supported-gap map (2026-10-13, read only)

Source review of `OsFileManagerApp.js`, `file-manager/*` and the shared base, matched against the installed evidence in
`scripts/test/files-live-contract.mjs` and `scripts/test/files-menu-audit.mjs`. "Lacks" means the path works through a shared
command that is installed-proven but has no installed click, key or DOM evidence of its own; "gate" means a real remaining
approval, privilege or fixture boundary. Nothing here is a promotion.

| Area | Visible job and path | Installed evidence | Remaining |
| --- | --- | --- | --- |
| State, navigation, tabs, view, sort, hidden files, panels, selection, refresh | `files.*` commands behind the toolbar, breadcrumbs, sidebar and tab strip | 25 mapped jobs in the full contract; search typing, clear, filter radios, recursion, double-click open, context-menu Open and Open With | Lacks: real clicks on the view and sort controls, breadcrumb segments, sidebar places, back/forward/up and the tab strip (same commands) |
| Create, rename, copy/move, trash, restore, delete, compress, extract | `files.entry.*`, `files.archive.*` | Installed commands incl. archives and virtual archives | Lacks: clicks on the context-menu entries Cut, Copy, Paste, Move to Trash, Delete Permanently, Rename, Compress to ZIP, Extract Here, Empty Trash, Restore. The menu is now reachable on `shell:system_overlay`, and destructive entries are safe on an owned fixture |
| Search | `files.search.*` | start, inspect, clear, positive running cancel (rg child observed and retired), filter interactions | None open; `files.search.cancel` is mapped as a proposal, accepted by the coordinator |
| File preview panel | `FilePreviewPanel`: text and Markdown by `readFile`, image, audio, video, PDF and SVG by stream URL, archive listing | Panel toggle by `files.panels.set`; HTTP range for a virtual member | Lacks: an installed assertion that selecting an owned text fixture and an owned image renders their preview (read-only DOM check) |
| Properties panel | Metadata, `changePermissions` (mode only; no ownership editing) | None | Gap: no host test and no installed test reference `FileManagerRpc.changePermissions`; an owned fixture chmod with restore is safe and independent |
| Associations | Double-click `openFile`; menu Open; Open With submenu; Set Default Application; Other Application | Plain JSON dblclick, menu Open, Open With Text Editor; virtual member default; symlink refusal | Gate: Set Default Application writes the user's association (belongs to the Open With app contract, must be restored); Other Application and native third-party entries launch outside first-party surfaces and need a person |
| Embedded terminal drawer | Divider and expand/collapse persisted as `terminalExpanded` / `terminalHeight`; the shell is the Terminal panel | Terminal qualification is separate (14 of 16 jobs, copy and paste approvals pending) | Lacks: any Files-level evidence of the drawer toggle and its persisted size; no Files command. The folder sync is not promised by any label |
| Cross-filesystem directory workflows | Transfer worker (staged copy and per-entry removal); rename refuses folders across devices (`CROSS_DEVICE_DIRECTORY`) | Host: `files-transfer-real-device.test.js` uses a real second filesystem (tmpfs under /dev/shm), plus simulated EXDEV tests | Gate: installed needs a second filesystem inside the user's home (path resolution is home-scoped); that needs a privileged mount or removable media, so it is a person or privileged-service boundary |
| Cloud drives, mounts, removable media | Sidebar lists enabled cloud drives (`StorageRpc.listDrives`) and removable media with an eject (`DiskRpc.removable`) | None in Files | Gate: mount, unmount and eject are privileged and destructive; they belong to the Storage and Disks contracts |

## Permissions change contract

Measured defects (host, 2026-10-13): `FileManagerRpc.changePermissions` applied `chmod(parseInt(mode, 8))` to an unbounded
string, so `644abc` became 0644, `0o600` returned success and set mode 0000, `1e3` set 0001, `4755`/`7777` set special bits, and a
symlink path changed its target. The properties panel accepted 3 or 4 octal digits, synchronized the nine checkboxes with the
value masked to 0777 and still sent the 4 digit string, so what it showed was not what was applied.

Contract:

- **Mode.** Exactly three octal digits (`644`), optionally with a leading `0` (`0644`). Anything else is `INVALID_MODE`. A mode with
  setuid, setgid or sticky (`4755`, `7777`, `1644`) is `SPECIAL_BITS_NOT_SUPPORTED`; Files never sets special bits and never
  chowns.
- **Leaf.** The entry is opened once with `O_PATH | O_NOFOLLOW` (Linux): no read permission is needed, so an owner can still recover an
  entry whose mode is 000, write-only or an unsearchable folder (an `O_RDONLY` open would fail `EACCES`). Type and special bits are read
  from the opened inode and the mode is applied to that same inode through its `/proc/self/fd` name (`fchmod` is not allowed on an
  `O_PATH` descriptor). A symlink
  leaf is `SYMLINK_NOT_SUPPORTED` and its target is untouched; an entry that is not a regular file or a folder is
  `NOT_A_REGULAR_ENTRY`. A leaf replaced between the open and the change cannot redirect the change: it lands on the inode that
  was opened.
- **Existing special bits.** An inode that already carries setuid, setgid or sticky is refused `SPECIAL_BITS_NOT_SUPPORTED` before any change, so an ordinary-mode edit can never silently erase them; the panel shows such an entry read only (checkboxes and octal field disabled, the real four digit mode shown, the reason stated).
- **Hook.** `permissionBeforeChange` is an instance seam for the leaf-replacement test only; it is never an RPC input.
- **Panel.** The octal field takes exactly three digits and says so; the checkboxes and the field always agree with what is sent.
  Checkbox changes send three digits, as before.
- **Path boundary.** Unchanged and reported separately: `resolvePathSecurely` resolves `~` and normalizes, it does not confine to
  the user's home or resolve parent symlinks.

## Sort menu uses the exact transient result

Measured defect (test laptop, 2026-10-13): the toolbar Sort Options menu opens on the system overlay as a transient with a request id and
generation. Clicking an item closed the menu and changed nothing: the app waited for the legacy `desktop-context-menu-click`
socket broadcast (`socket.once`), which the overlay does not emit for a menu that has a request id; it completes it with
`triggerTransientAction`, which emits `transient-surface-result`. The file context menu works only because `FileBrowser` also
listens to `overlayBus().onMenuAction()`.

Contract:

- `showSortMenu` opens the menu as the app's own transient through the existing `TransientSurfaceClient` (`this.transients.open`),
  as the shell base does for the tab context menu: component `context_menu`, lane `interactive`, source the app id and this window's
  instance id in window coordinates, the anchor taken from the button, behavior as the desktop's own menus, props `type: "sort"` and
  the same items. The legacy `requestContextMenu` publication and its broadcast listener are removed.
- The outcome is the closed result of that handle, which the client routes by exact request id and generation and cleans up.
  Only `reason: "action"` runs anything, and the chosen action maps to the existing `files.sort.set` executor (Name, Size, Type and
  Date Modified keep the current order; Reverse Order flips it).
- Nothing runs when the menu was dismissed, replaced or cancelled, when the action is unknown, when the active tab is no longer the
  tab the menu was opened on, when the app was destroyed, or when the window instance changed.
- A menu that cannot be opened is logged and ignored.
- No new transport, socket, storage or window-event listener is added.

## Embedded terminal drawer

The optional shared TerminalPanel is mounted lazily through an explicit source
module URL. `embedded: true` starts one terminate-on-close shell owned by the
Files window, never adopting the user's Terminal app sessions. Its `cwd` is the
folder when first opened; later navigation never injects `cd` or any input.
Hiding retains that shell; destroying the window ends it. Late construction
results are destroyed rather than adopted by a closed window.

`FilesModel.setTerminalOpen` and the component's command field share the same
serialized toggle as status/menu bindings. The verifier checks bounded drawer
state and the owning PTY service's live session listing. State exposes open,
ready, session count, height and `followsFolder: false`, not session IDs/output.
Typing/output/resize automation and verified folder following are not claimed.

Package host tests cover single ownership, failed/late creation, no injected
navigation input and real command bindings. The existing `drawer` live selector
contains scoped earlier evidence, not automatic current whole-app acceptance.
New package migration validation uses owned fixtures and restores raw preferences.

## Inline creation in an empty folder

Found by the installed `create` gate: New Folder... and New File... from the empty-area context menu did nothing in a truly empty folder. `FileBrowser.render()` draws only `.ofm-empty-state` for zero items, and both create flows looked for a grid, list or tree to host the inline editor, found none and returned silently.

- Fix: one shared `_inlineCreationHost()`. A populated folder keeps its existing grid, list or tree. A truly empty folder gets a temporary `ofm-browser-grid ofm-inline-host` for the life of the editor and the empty state is hidden meanwhile; releasing the host restores the exact original appearance. A committed create re-renders the browser through the same `files.entry.create` command; no parallel handler.
- Related defect fixed in the same functions: a failed create (for example the name exists) called the idempotent `cleanup()` after `finished` was already true, so the dead inline row stayed. A real `teardown()` now runs on failure, cancel and blank input.
- Not changed: the rename editor has the same `finished` then `cleanup()` shape on its error path; it is reported, not fixed here.
- Proof: `tests/files-inline-create-empty.test.js` (fails on the previous code for the empty cases, cancel, blank and error), live `create` (truly empty folder) and `create-seeded` (regression) gates, retained artifacts.

## Job and test inventory

The optional package `tests/qualification.json` retains supported jobs, honest
unsupported/partial gaps and host/installed script references. It is not runtime
capability metadata. Runtime discovery derives from app.json and component fields;
never recreate the removed app AI-description JSON to satisfy a test gate.
Host acceptance, current native migration evidence and whole-release qualification
remain separate. The shared TerminalPanel tests remain in the core service suite.

## Rename editor teardown on refusal

Reproduced live before the fix (`files-rename-refuse-20261013T160224Z.json`, sha256 `e8e69183a1753a7958d9f1e6e8d0688afb048426ed150bd7fd23726e980a3b42`): a rename the backend refuses (a name containing a path separator) left the inline input on screen, the original name hidden, and the editing flag stuck for the rest of the render. The cause was a known shape: the commit sets `finished = true` before awaiting the command, then its error and Cancel paths called the idempotent `cleanup()`, which returned immediately.

- Fix: a `teardown()` that always runs on failure and on declining the replace prompt, with `cleanup()` kept as the idempotent cancel path. `teardown()` touches only this editor's own nodes (a newer render's row is a different node, and the stale detached nodes are inert) and clears `_isEditingInline` only while this editor still owns the editing token, so a newer editor's flag is never cleared. The create editors use the same token guard.
- Not changed: when the name already exists the human decision (Replace) is still the existing confirmation dialog. The live gate uses a refused name with a path separator so no native dialog is reachable.
- Proof: host tests in `tests/files-inline-create-empty.test.js` (editor torn down, original name visible, next edit allowed, newer editor and replaced row untouched) and the live `rename-refuse` selector (unchanged source bytes and listing, no popup, editor gone, a second F2 opens and Escape closes it).

Review amendment: an editor's teardown removes only its own input, row and host. The original label, the shared empty state, the focus and the editing flag are restored only while that editor still owns the editing token, so a stale teardown can never steal focus, reveal the hidden label or clear the flag of a newer editor on the same row or in the same folder. Host regressions for the same-row rename case and the create case fail on the unguarded teardown.

## Operation matrix (app-level closure, software-only)

Evidence artifacts live under `.runtime/test-artifacts/` (retained, never rewritten). Every live gate refuses a nonempty user selection and an existing popup, uses unique owned fixtures, and asserts the original tab, folder, view, sort, hidden, panel and selection state afterwards. Targets are the identities recorded in each artifact. "Whole run" is the default `just test-files-live <instance> <uid>`.

| Supported job | Human path (verifier) | Evidence |
|---|---|---|
| read-state, read-entries | command (files.state, files.entries) | host + whole run |
| navigate, history-step | breadcrumb, back/forward/up buttons, sidebar Home and places, Backspace (files.state path + backend listing) | `nav`; `closure` 162404 |
| refresh | toolbar button, Ctrl+R, View menu (new loadId + entry added behind the browser) | `bindings` 161355; `viewmenu` 161625 |
| set-view, set-sort | toolbar buttons, sort menu (exact transient handle), View menu View Mode and Sort By / Reverse Order | `nav`; `closure` 162404 |
| set-hidden, set-panels | eye toggle, Ctrl+H, preview toggle and right tabs, Ctrl+P, rendered View menu Sidebar and Preview Panel, wide-preview button | `bindings`; `viewmenu` |
| new-tab, select-tab, close-tab | tab strip, rendered New Tab and Close Tab rows, Ctrl+T, Ctrl+W | `nav`; `closure` |
| set-selection, read-entry | row click, Ctrl+click, Ctrl+A, preview pane against an independent readFile | `bindings`; `closure` |
| create-entry | empty-area menu New Folder / New File + inline editor, truly empty and seeded folders | `create`, `create-seeded` |
| rename-entry | menu Rename, F2, refused rename teardown | `mutate`, `mutate-keys`, `rename-refuse` |
| copy-or-move | menu Copy/Cut/Paste, Ctrl+C/V, same-folder (Copy)/(Copy 2), synthetic drop move; exact fixture task correlation | `clipboard`, `clipboard-same`, `closure` |
| trash-entries, restore-from-trash | menu, Delete key, Trash view Restore; owning trashinfo identity | `mutate`, `mutate-keys` |
| compress-archive, extract-archive | menu ZIP then Extract Here; commands tar.gz and tar.xz | `archive`, `formats` |
| search, inspect-search, clear-search, cancel-search | search box, filters, native child cancellation | whole run |
| toggle-terminal-drawer | status link, rendered View menu row, command; owning PTY listing | drawer artifacts (default VM) |
| delete-permanently | command only; human path is the native confirmation | host + whole run |

Defects found and fixed in this closure: sort menu items without effect, mode-000 owner recovery, drawer adopting Terminal sessions and `cd` injection, New Folder/New File in an empty folder, rename/create editor teardown and newer-editor guards.

Not software-only, by reason: native confirmation dialogs (Delete Permanently, Empty Trash, paste and rename Replace, Open With Set Default); privileged or hardware (cloud drives, mounts, eject, cross-filesystem copy); unsupported by design (drawer input, output, resize command, cwd following). Missing automation, not a code bug: real pointer drag-and-drop (the closure gate dispatches synthetic drop events with a stub DataTransfer) and the drawer divider drag.
