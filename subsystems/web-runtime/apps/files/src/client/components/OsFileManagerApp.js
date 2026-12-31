import { ownItems } from "../FolderTree.js";
import { OsAppShellBase, path, command, state, watchUnhandledFailures } from "@appmage/app-sdk";
import { FilesModel, SORT_FIELDS, VIEW_MODES } from "../FilesModel.js";
import { FileTaskTracker } from "../FileTaskTracker.js";
import { taskOutcome, mediaName, mediaReason } from "@appmage/app-sdk/tasks";
import { FilesSearchModel } from "../FilesSearchModel.js";
import { empty, pathSchema, conflict, extractConflict, idSchema } from "../FilesSchemas.js";
import { readFilesConfig } from "../filesConfig.js";
import { FilePrint } from "../FilePrint.js";
import { fitColumns, dragLimit } from "../filesColumns.js";
export class OsFileManagerApp extends OsAppShellBase {
  filesSearchState = state({
    id: "files.search.state",
    description: "Read the synchronous live search identity, tab/folder, streamed phase, count, truncation and typed failure. Use search.inspect for backend verification. No query or file content.",
    inputSchema: empty,
    subscribe: notify => this.searchModel.files.subscribe(notify)
  }, () => this.searchModel.snapshot());

  filesSearchResults = state({
    id: "files.search.results",
    description: "Read at most ten live UI search results for an exact current search ID. Content snippets require explicit includeContent. Use search.inspect for independent backend readback; truncation is not exhaustive completion.",
    inputSchema: { type: "object", properties: { searchId: idSchema, offset: { type: "integer", minimum: 0, maximum: 500 }, limit: { type: "integer", minimum: 0, maximum: 10 }, includeContent: { type: "boolean" } }, required: ["searchId"], additionalProperties: false }
  }, input => this.searchModel.results(input));

  filesSearchStart = command({
    id: "files.search.start", risk: "local-write", everyday: true, sameAction: { "FileManagerRpc.cancelSearch": "A new search takes the place of the one shown in the window; the method stops any search, also another window's." },
    description: "Search the current folder/tab for text as typed: names ignore case, contents are case-sensitive. In a name search with a *, * stands for any characters and ? for one (*.pdf). Verification confirms admission/ownership only; read search state for terminal completion.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 512 }, mode: { type: "string", enum: ["name", "content"] }, recursive: { type: "boolean" }, extension: { type: "string", maxLength: 24 } }, required: ["query"], additionalProperties: false },
    enabled: () => this.searchModel.files.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => ({ passed: (await this.searchModel.owner(result.searchId)).searchId === result.searchId, scope: "search-admission-not-completion" })
  }, input => this.searchModel.start(input));

  filesSearchInspect = command({
    id: "files.search.inspect", risk: "read",
    description: "Verify one exact current search against the owning backend record, optionally reading at most ten results. A terminal record must agree with the live result stream; failed/truncated phases stay explicit.",
    inputSchema: { type: "object", properties: { searchId: idSchema, offset: { type: "integer", minimum: 0, maximum: 500 }, limit: { type: "integer", minimum: 0, maximum: 10 }, includeContent: { type: "boolean" } }, required: ["searchId"], additionalProperties: false },
    verify: (input, result) => ({ passed: this.searchModel.require(input.searchId).searchId === result.searchId, scope: "backend-search-snapshot", phase: result.phase, truncated: result.truncated })
  }, ({ searchId, ...options }) => this.searchModel.owner(searchId, options));

  filesSearchCancel = command({
    id: "files.search.cancel", risk: "local-write", everyday: true, sameAction: { "FileManagerRpc.cancelSearch": "Stops the search shown in the window; the method stops any search, also another window's." },
    description: "Stop one exact current search via its owned child handle. Completed searches remain completed; cancellation never adopts another search.",
    inputSchema: { type: "object", properties: { searchId: idSchema }, required: ["searchId"], additionalProperties: false },
    verify: async (_input, result) => ({ passed: await this.searchModel.ended(result.searchId), scope: "search-terminal" })
  }, input => this.searchModel.cancel(input));

  filesSearchClear = command({
    id: "files.search.clear", risk: "local-write", everyday: true,
    sameAction: { "FileManagerRpc.cancelSearch": "Goes back from the search shown in the window to its folder; the method stops any search, also another window's." },
    description: "Retire current search and restore a completed listing of the current folder in the same tab.",
    inputSchema: empty,
    enabled: () => this.searchModel.files.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: this.searchModel.current === null && this.searchModel.app.workspaceLoadState?.loadId === result.loadId && this.searchModel.app.workspaceLoadState?.phase === "ready" })
  }, () => this.searchModel.clear());

  filesState = state({
    id: "files.state", private: { none: "the folders open in the window and how they are shown, no file names" }, returns: "others",
    description: "Read the bounded Files state: tabs, current path, load phase, history, view, sort, hidden-file and panel settings, selection count. Never lists file names.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.snapshot());

  filesEntries = state({
    id: "files.entries",
    description: "Read a bounded page (at most 100) of the current folder's loaded entries: name, path, folder flag, size, modified time, selected.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0, maximum: 1000000 } }, additionalProperties: false },
    subscribe: notify => this.model.subscribe(notify)
  }, input => this.model.entries(input));

  filesNavigate = command({
    id: "files.navigate", risk: "local-write", everyday: true, paths: { path: "read" },
    intents: ["open my downloads", "open the folder", "go to my documents"],
    description: "Open a folder in the active tab by canonical absolute path (or ~ / ~/sub). Verified by the completed listing of that exact folder in the same tab.",
    inputSchema: { type: "object", properties: { path: pathSchema }, required: ["path"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => {
      const state = this.model.app.workspaceLoadState;
      return { passed: String(this.model.app.activeTabId) === result.tabId && this.model.app.currentPath === result.directoryPath && state?.tabId === result.tabId && state.directoryPath === result.directoryPath && state.loadId === result.loadId && state.phase === "ready" && state.entryCount === result.entryCount, phase: state?.phase || "not-ready" };
    }
  }, input => this.model.navigate(input));

  filesHistoryGo = command({
    id: "files.history.go", risk: "local-write", everyday: true,
    description: "Go back or forward in the tab's history, or up to the parent folder.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["back", "forward", "up"] } }, required: ["direction"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: this.model.app.currentPath === result.directoryPath && this.model.app.workspaceLoadState?.phase === "ready" })
  }, input => this.model.goHistory(input));

  filesRefresh = command({
    id: "files.refresh", risk: "local-write", everyday: true,
    description: "Reload the current folder; verified by a newer completed listing.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => {
      const current = this.model.app.workspaceLoadState;
      return { passed: result.advanced === true && String(this.model.app.activeTabId) === result.tabId && this.model.app.currentPath === result.directoryPath
        && current?.phase === "ready" && current.tabId === result.tabId && current.directoryPath === result.directoryPath && current.loadId >= result.loadId };
    }
  }, () => this.model.refresh());

  filesViewSet = command({
    id: "files.view.set", intents: ["show the files as a list with details", "show files as icons", "list view", "tree view"], risk: "local-write", everyday: true,
    description: "Switch between icon, grid (details) and tree views.",
    inputSchema: { type: "object", properties: { mode: { type: "string", enum: VIEW_MODES } }, required: ["mode"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input) => ({ passed: this.model.app.viewMode === input.mode && this.model.app.browser?.viewMode === input.mode })
  }, input => this.model.setView(input));

  filesTreeSetOpen = command({
    id: "files.tree.set-open", risk: "local-write", paths: { path: "read" },
    description: "Open or close one shown folder in the tree view, as its arrow does. The folder that the window shows does not change.",
    inputSchema: { type: "object", properties: { path: { type: "string", maxLength: 4096 }, open: { type: "boolean" } }, required: ["path", "open"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input, result) => ({ passed: result.open === input.open && this.model.app.browser.tree.isOpen(result.path) === input.open })
  }, input => this.model.setFolderOpen(input));

  filesTerminalSetOpen = command({
    id: "files.terminal.set-open", intents: ["open the terminal at the bottom of files", "terminal in the files window"], risk: "local-write",
    description: "Show or hide the embedded terminal drawer. Opening starts ONE shell that belongs to this window and is terminated when the window closes; the user's Terminal app sessions are never adopted or changed. The shell starts in the folder shown when the drawer first opens and never follows later folder changes (state reports followsFolder false). Opening answers sessionIds: with them TerminalRpc.writeInput types into the drawer and TerminalRpc.readOutputSnapshot reads it. Verified by the bounded drawer state and, when opening, by the owning PTY service listing the drawer's shell as not exited. Hiding keeps the shell for the life of the window. There is no input or output command.",
    inputSchema: { type: "object", properties: { open: { type: "boolean" } }, required: ["open"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async input => {
      const terminal = this.model.terminalState();
      if (!input.open) return { passed: terminal.open === false, terminal };
      const exists = terminal.open && terminal.ready ? await this.model.terminalSessionsExist() : false;
      return { passed: terminal.open === true && terminal.ready === true && exists, terminal, ownedSessionListed: exists };
    }
  }, input => this.model.setTerminalOpen(input));

  filesSortSet = command({
    id: "files.sort.set", risk: "local-write", everyday: true,
    description: "Sort the folder by name, size, type or date, ascending or descending.",
    inputSchema: { type: "object", properties: { by: { type: "string", enum: SORT_FIELDS }, order: { type: "string", enum: ["asc", "desc"] } }, required: ["by", "order"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input) => ({ passed: this.model.app.browser?.sortBy === input.by && this.model.app.browser?.sortOrder === input.order })
  }, input => this.model.setSort(input));

  filesHiddenSet = command({
    id: "files.hidden.set", risk: "local-write", everyday: true,
    description: "Show or hide dot-files. Verified against an independent listing with the same setting.",
    inputSchema: { type: "object", properties: { show: { type: "boolean" } }, required: ["show"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input) => {
      const listing = await this.model.rpc("FileManagerRpc.listDirectory", { directoryPath: this.model.app.currentPath, showHidden: input.show });
      return { passed: this.model.app.showHidden === input.show && this.model.app.workspaceLoadState?.phase === "ready" && this.model.app.workspaceLoadState.entryCount === listing.files.length, entries: listing.files.length };
    }
  }, input => this.model.setHidden(input));

  filesPanelsSet = command({
    id: "files.panels.set", intents: ["open the preview panel", "show the preview panel", "hide the sidebar", "show the properties panel"], risk: "local-write", everyday: true,
    description: "Show or hide the preview panel and sidebar, widen the preview, or choose the right-hand tab (preview or properties).",
    inputSchema: { type: "object", properties: { preview: { type: "boolean" }, sidebar: { type: "boolean" }, widePreview: { type: "boolean" }, rightTab: { type: "string", enum: ["preview", "properties"] } }, additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input) => ({ passed: (input.preview === undefined || (this.model.app.previewExpanded !== false) === input.preview && (this.model.app.previewPane?.hidden === !input.preview || input.preview && this.model.app.previewPane?.dataset.autoCollapsed === "true")) && (input.sidebar === undefined || (this.model.app.sidebarExpanded !== false) === input.sidebar && this.model.app.sidebarPane?.hidden === !input.sidebar) && (input.widePreview === undefined || (this.model.app.previewWide === true) === input.widePreview) && (input.rightTab === undefined || this.model.app.activeRightTab === input.rightTab) })
  }, input => this.model.setPanels(input));

  filesTabNew = command({
    id: "files.tab.new", risk: "local-write", paths: { path: "read" },
    description: "Open a new tab (at the current folder, or at the given path).",
    inputSchema: { type: "object", properties: { path: pathSchema }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: this.model.app._tabs.some(item => String(item.id) === result.tabId) && String(this.model.app.activeTabId) === result.tabId, tabId: result.tabId })
  }, input => this.model.newTab(input));

  filesTabSelect = command({
    id: "files.tab.select", risk: "local-write", everyday: true,
    description: "Activate one tab by exact id.",
    inputSchema: { type: "object", properties: { tabId: { type: "string", maxLength: 128 } }, required: ["tabId"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (_input, result) => ({ passed: String(this.model.app.activeTabId) === result.tabId })
  }, input => this.model.selectTab(input));

  filesTabClose = command({
    id: "files.tab.close", risk: "local-write",
    description: "Close one tab by exact id (the last tab cannot be closed).",
    inputSchema: { type: "object", properties: { tabId: { type: "string", maxLength: 128 } }, required: ["tabId"], additionalProperties: false },
    enabled: () => this.model.ready && (this.model.app._tabs || []).length > 1,
    verify: (input, result) => ({ passed: !this.model.app._tabs.some(item => String(item.id) === input.tabId) && this.model.app._tabs.length === result.remaining })
  }, input => this.model.closeTab(input));

  filesSelectionSet = command({
    id: "files.selection.set", risk: "local-write", everyday: true, paths: { "paths[]": "read" },
    description: "Select exactly the given entries of the current folder (paths, at most 200) or all/none.",
    inputSchema: { type: "object", properties: { paths: { type: "array", maxItems: 200, items: pathSchema }, all: { type: "boolean" } }, additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (_input, result) => {
      const selected = [...this.model.app.browser.selectedIds];
      return { passed: selected.length === result.count && result.paths.every(path => selected.includes(path)), count: selected.length };
    }
  }, input => this.model.setSelection(input));

  filesEntryRead = command({
    id: "files.entry.read", risk: "read", paths: { path: "read" },
    description: "Read one entry's metadata (kind, size, modified time) and, for files up to 8 MB, its SHA-256 digest when digest is true. Never returns file content.",
    inputSchema: { type: "object", properties: { path: pathSchema, digest: { type: "boolean" } }, required: ["path"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: typeof result.path === "string" && result.path.length > 0 })
  }, input => this.model.readEntry(input));

  filesEntryPrint = command({
    id: "files.entry.print", risk: "local-write", paths: { "paths[]": "read" },
    description: "Print up to 50 pictures and text files: opens the print window with each file on a new page; the person chooses the printer there. A PDF, office document or web page is taken alone and opens in its own app (openedInApp), where it is printed. Videos, archives and folders are refused.",
    intents: ["print this file", "print these photos", "print notes.txt"],
    inputSchema: { type: "object", properties: { paths: { type: "array", maxItems: 50, items: pathSchema } }, required: ["paths"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result.printWindowOpened === true || result.openedInApp === true })
  }, input => this.model.printEntries(input));

  filesEntryCreate = command({
    id: "files.entry.create", risk: "local-write", paths: { parentPath: "write, named name" },
    description: "Create an empty file or a folder with an exact name in the current folder (or parentPath). Never replaces an existing entry. Confirmed by listing the parent.",
    inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["file", "folder"] }, name: { type: "string", maxLength: 255 }, parentPath: pathSchema }, required: ["kind", "name"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
      const entry = await this.model.find(result.path);
      return { passed: Boolean(entry) && (result.kind === "folder" ? entry.isDir === true : entry.isDir !== true && entry.size === 0), path: result.path };
    }
  }, input => this.model.createEntry(input));

  filesEntryRename = command({
    id: "files.entry.rename", risk: "local-write", loses: { onConflict: "replace" }, paths: { path: "write-tree, renamed newName" },
    description: "Rename one entry within its folder. Refuses when the new name exists unless onConflict is 'replace'. Confirmed by the old name being gone and the new one present with the same size and digest.",
    inputSchema: { type: "object", properties: { path: pathSchema, newName: { type: "string", maxLength: 255 }, onConflict: conflict }, required: ["path", "newName"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
      const moved = await this.model.until(async () => (await this.model.find(result.to)) && !(await this.model.find(result.from)));
      const entry = await this.model.find(result.to);
      const same = !result.sha256 || (await this.model.digest(result.to, entry?.size)) === result.sha256;
      return { passed: Boolean(moved) && Boolean(entry) && entry.isDir === result.isDir && same, to: result.to };
    }
  }, input => this.model.renameEntry(input));

  filesEntryTransfer = command({
    id: "files.entry.transfer", risk: "outward",
    sameAction: { "FileManagerRpc.copyOrMove": "The word transfer makes the command ask; both copy or move on this computer and send nothing." }, paths: { "paths[]": "read-tree, write-tree if move", targetDirectory: "write, named paths[]" },
    description: "Copy or move up to 50 entries into a folder. Refuses name collisions unless onConflict is 'replace'. Runs as a background task without a time limit that also survives closing Files. Result state 'completed': confirmed by the destination entries (with matching SHA-256 for small files) and, for moves, the sources being gone. Result state 'running': NOT finished yet; read the task by its taskId in the background tasks, or stop it with files.task.cancel.",
    inputSchema: { type: "object", properties: { paths: { type: "array", maxItems: 50, items: pathSchema }, targetDirectory: pathSchema, move: { type: "boolean" }, onConflict: conflict }, required: ["paths", "targetDirectory"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
      // the exact owning task must be terminal and every path must have ended copied or moved
      if (result.state !== "completed") return this.model.stillRunning(result) || { passed: false, reason: "task-not-terminal" };
      const checks = await Promise.all(result.plan.map(async item => {
        const destination = item.sameDirectory ? null : `${result.target === "/" ? "" : result.target}/${item.name}`;
        if (item.sameDirectory) {
          const copyName = await this.model.until(async () => (await this.model.list(result.target)).files.find(entry => entry.name !== item.name && entry.name.startsWith(`${this.filesStem(item.name)} (Copy`)), this.model.transferWaitMs);
          return Boolean(copyName) && (await this.model.digest(copyName.path, copyName.size)) === item.sha256;
        }
        const arrived = await this.model.until(async () => this.model.find(destination), this.model.transferWaitMs);
        if (!arrived || arrived.isDir !== item.isDir) return false;
        if (item.sha256 && (await this.model.until(async () => (await this.model.digest(destination, arrived.size)) === item.sha256, this.model.transferWaitMs)) === null) return false;
        if (result.move && !(await this.model.until(async () => !(await this.filesEntryExists(item.source)), this.model.transferWaitMs))) return false;
        return true;
      }));
      return { passed: checks.every(Boolean), transferred: checks.filter(Boolean).length };
    }
  }, async input => this.model.settled(await this.model.transfer(input), ["copied", "moved"]));

  filesArchiveCompress = command({
    id: "files.archive.compress", risk: "local-write", loses: { onConflict: "replace" }, paths: { "paths[]": "read-tree", targetDirectory: "write, named archiveName" },
    description: "Create a NEW archive (zip, tar.gz or tar.xz) from up to 50 entries of one folder. The name must end with the format; an existing archive is refused unless onConflict is 'replace'. Confirmed by the exact owning task result and by the archive's own listing.",
    inputSchema: { type: "object", properties: { paths: { type: "array", maxItems: 50, items: pathSchema }, archiveName: { type: "string", maxLength: 255 }, format: { type: "string", enum: ["zip", "tar.gz", "tar.xz"] }, targetDirectory: pathSchema, onConflict: conflict }, required: ["paths", "archiveName", "format"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
      if (result.state !== "completed") return this.model.stillRunning(result) || { passed: false, reason: "task-not-terminal" };
      const listing = await this.model.until(async () => { try { return await this.model.list(result.archivePath); } catch { return null; } }, this.model.transferWaitMs);
      const inside = new Set((listing?.files || []).map(item => String(item.name).split("/")[0]));
      const missing = result.names.filter(name => !inside.has(name));
      return { passed: Boolean(listing) && missing.length === 0, entries: inside.size, missing: missing.slice(0, 8) };
    }
  }, async input => this.model.settled(await this.model.compress(input), ["created"]));

  filesArchiveExtract = command({
    id: "files.archive.extract", risk: "local-write", loses: { onConflict: "replace" }, paths: { archivePath: "read, write-into its folder unless targetDirectory", targetDirectory: "write-into" },
    description: "Extract an archive into a folder (the archive's folder by default). Every top-level entry is published with the conflict policy. For a name that is there already: 'refuse' (default, that entry fails), 'replace', 'keep-both' (the new one gets a number) or 'skip'. Confirmed by the exact owning task result and by every top-level entry existing in the target.",
    inputSchema: { type: "object", properties: { archivePath: pathSchema, targetDirectory: pathSchema, onConflict: extractConflict }, required: ["archivePath"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
      if (result.state !== "completed") return this.model.stillRunning(result) || { passed: false, reason: "task-not-terminal" };
      const present = await Promise.all(result.names.map(name => this.model.until(async () => this.model.find(`${result.target === "/" ? "" : result.target}/${name}`), this.model.transferWaitMs)));
      return { passed: present.every(Boolean), extracted: present.filter(Boolean).length };
    }
  }, async input => this.model.settled(await this.model.extract(input), ["extracted", "skipped"]));

  filesEntryTrash = command({
    id: "files.entry.trash", risk: "destructive", paths: { "paths[]": "write-tree" },
    description: "Move up to 50 entries to the Trash (reversible). Protected folders (home and the standard folders) are refused. Confirmed by the sources being gone and new Trash entries appearing.",
    inputSchema: { type: "object", properties: { paths: { type: "array", maxItems: 50, items: pathSchema } }, required: ["paths"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
      if (this.model.stillRunning(result)) return this.model.stillRunning(result);
      const gone = await Promise.all(result.sources.map(source => this.model.until(async () => !(await this.filesEntryExists(source)))));
      const trash = (await this.model.list(result.trashDir)).files.map(item => item.name);
      const added = trash.filter(name => !result.trashBefore.includes(name));
      return { passed: gone.every(Boolean) && added.length >= result.sources.length, added: added.length };
    }
  }, input => this.model.trash(input));

  filesEntryRestore = command({
    id: "files.entry.restore", risk: "local-write", paths: { "paths[]": "write, from trash" },
    description: "Restore up to 50 Trash entries to their original locations. Refuses when the original location is occupied. Confirmed by the original reappearing and the Trash entry going away.",
    inputSchema: { type: "object", properties: { paths: { type: "array", maxItems: 50, items: pathSchema } }, required: ["paths"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
      if (this.model.stillRunning(result)) return this.model.stillRunning(result);
      const back = await Promise.all(result.plan.map(async item => Boolean(await this.model.until(() => this.filesEntryExists(item.original))) && !(await this.filesEntryExists(item.trashPath))));
      return { passed: back.every(Boolean) };
    }
  }, input => this.model.restore(input));

  filesEntryDelete = command({
    id: "files.entry.delete", risk: "destructive", paths: { "paths[]": "write-tree" },
    description: "DESTRUCTIVE and irreversible. Permanently delete up to 50 named entries. Protected folders are refused. To empty the whole Trash use FileManagerRpc.emptyTrash. Confirmed by the sources being gone.",
    inputSchema: { type: "object", properties: { paths: { type: "array", maxItems: 50, items: pathSchema } }, required: ["paths"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
      if (result.state !== "completed") return this.model.stillRunning(result) || { passed: false, reason: "task-not-terminal" };
      const gone = await Promise.all(result.sources.map(source => this.model.until(async () => !(await this.filesEntryExists(source)))));
      return { passed: gone.every(Boolean), deleted: gone.filter(Boolean).length };
    }
  }, async input => this.model.settled(await this.model.deleteEntries(input), ["deleted", "absent"]));

  filesDiskOpen = command({
    id: "files.disk.open", risk: "local-write", paths: { disk: "none" },
    description: "Open a plugged-in USB stick, card or external disk by its id or name (files.state lists them) and return its folder.",
    inputSchema: { type: "object", properties: { disk: { type: "string", maxLength: 128 } }, required: ["disk"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => ({ passed: Boolean(result.path) && Array.isArray((await this.rpc("FileManagerRpc.listDirectory", { directoryPath: result.path }))?.files) })
  }, input => this.model.removableDisk("open", input));

  filesDiskEject = command({
    id: "files.disk.eject", risk: "local-write", intents: ["eject the usb stick in files"], paths: { disk: "none" },
    description: "Write everything out and eject a USB stick, card or external disk by its id or name. It may be pulled out only when safeToRemove is true; state writing means it is still going on and a notification follows.",
    inputSchema: { type: "object", properties: { disk: { type: "string", maxLength: 128 } }, required: ["disk"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (_input, result) => result.state === "writing" ? { passed: true, finished: false } : { passed: result.safeToRemove }
  }, input => this.model.removableDisk("eject", input));

  filesTaskCancel = command({
    id: "files.task.cancel", risk: "local-write", intents: ["cancel the running copy", "stop copying the files"],
    description: "Stop one running copy, move, deletion or archive task by its exact taskId. Items that were already finished stay; the item in progress is left out completely and its original is kept. Confirmed by the task's own state.",
    inputSchema: { type: "object", properties: { taskId: { type: "string", maxLength: 128 } }, required: ["taskId"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (_input, result) => {
      const task = await this.model.awaitTask(result.taskId, 8000);
      return { passed: Boolean(task), state: task?.status || null, done: task ? taskOutcome(task).done : null };
    }
  }, input => this.model.cancelTask(input));

  async filesEntryExists(entryPath) { return Boolean(await this.model.find(entryPath)); }
  filesStem(name) { return name.replace(/\.[^.]*$/u, ""); }
  static styles = `${OsAppShellBase.styles}
    :root {
      --fm-primary: var(--os-accent, var(--bs-primary));
      --fm-primary-hover: var(--os-hover-bg, var(--bs-primary-border-subtle));
      --fm-bg: var(--os-surface-0, var(--bs-body-bg));
      --fm-sidebar-bg: var(--os-surface-1, var(--bs-secondary-bg));
      --fm-border: var(--os-border-color, var(--bs-border-color-translucent));
      --fm-text: var(--os-text-primary, var(--bs-body-color));
      --fm-text-muted: var(--os-text-muted, var(--bs-secondary-color));
    }
    .ofm-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      background: var(--fm-bg);
      backdrop-filter: var(--os-surface-overlay-blur, blur(16px));
      -webkit-backdrop-filter: var(--os-surface-overlay-blur, blur(16px));
      color: var(--fm-text);
      font-family: var(--os-font-ui);
    }
    /* Horizontal 3-Column Split Workspace */
    .ofm-workspace-container {
      flex: 1 1 auto;
      display: flex;
      min-block-size: 0;
      border-block-end: 1px solid var(--fm-border);
    }
    .ofm-pane {
      display: flex;
      flex-direction: column;
      min-inline-size: 0;
      overflow: hidden;
    }
    .ofm-sidebar-pane {
      flex: 0 0 240px;
      background: var(--fm-sidebar-bg);
      border-inline-end: 1px solid var(--fm-border);
    }
    .ofm-browser-pane {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
    }
    .ofm-preview-pane {
      flex: 0 0 320px;
      border-inline-start: 1px solid var(--fm-border);
      background: var(--fm-sidebar-bg);
    }
    .ofm-pane[hidden] {
      display: none !important;
    }
    /* Split Handles */
    .ofm-divider {
      inline-size: 4px;
      background: transparent;
      cursor: col-resize;
      transition: background var(--os-motion-duration-base);
      -webkit-app-region: no-drag;
      z-index: 10;
    }
    .ofm-divider:hover {
      background: var(--fm-primary);
    }
    /* Embedded Bottom Drawer (Terminal) */
    .ofm-bottom-drawer {
      block-size: 260px;
      border-block-start: 1px solid var(--fm-border);
      background: rgba(5, 5, 10, 0.9);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      transition: block-size var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }
    .ofm-bottom-drawer[data-collapsed="true"] {
      block-size: 0px !important;
      border-block-start: 0;
    }
    .ofm-terminal-divider {
      block-size: 4px;
      background: transparent;
      cursor: row-resize;
      transition: background var(--os-motion-duration-base);
      z-index: 10;
      flex: 0 0 4px;
    }
    .ofm-terminal-divider:hover {
      background: var(--fm-primary);
    }
    /* Custom Header Bar Injection */
    .ofm-toolbar {
      display: flex;
      align-items: center;
      padding: 8px 12px;
      gap: 12px;
      background: var(--os-surface-2, var(--bs-tertiary-bg));
      border-block-end: 1px solid var(--fm-border);
    }
    .ofm-nav-buttons {
      display: flex;
      gap: 4px;
    }
    .ofm-nav-btn {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-xs);
      color: var(--fm-text);
      inline-size: 32px;
      block-size: 32px;
      display: grid;
      place-items: center;
      cursor: pointer;
    }
    .ofm-nav-btn:hover:not(:disabled) {
      background: var(--os-hover-bg, color-mix(in srgb, var(--os-accent) 10%, transparent));
    }
    .ofm-nav-btn:disabled {
      opacity: 0.3;
      cursor: not-allowed;
    }
    .ofm-search-wrap {
      position: relative;
      inline-size: 32px;
      block-size: 32px;
      transition: inline-size var(--os-motion-duration-base) cubic-bezier(0.4, 0, 0.2, 1), background var(--os-motion-duration-base);
      border-radius: var(--os-radius-sm);
      overflow: hidden;
      display: flex;
      align-items: center;
      background: transparent;
    }
    .ofm-search-wrap:hover {
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    }
    .ofm-search-wrap:focus-within,
    .ofm-search-wrap:has(.ofm-search-input:not(:placeholder-shown)) {
      inline-size: 260px;
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
      cursor: default;
      overflow: visible;
    }
    .ofm-search-input {
      inline-size: 100%;
      block-size: 100%;
      background: transparent;
      border: 1px solid transparent;
      border-radius: var(--os-field-radius);
      padding: 6px 54px 6px 30px;
      color: var(--fm-text);
      font-size: var(--os-field-size);
      outline: none;
      opacity: 0;
      transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard), border-color var(--os-motion-duration-base);
      cursor: pointer;
    }
    .ofm-search-wrap:focus-within .ofm-search-input,
    .ofm-search-wrap:has(.ofm-search-input:not(:placeholder-shown)) .ofm-search-input {
      border-color: var(--fm-border);
      opacity: 1;
      cursor: text;
    }
    .ofm-search-input:focus {
      border-color: var(--fm-primary) !important;
    }
    .ofm-search-icon {
      position: absolute;
      inset-inline-start: 8px;
      inset-block-start: 50%;
      transform: translateY(-50%);
      color: var(--fm-text-muted);
      pointer-events: none;
      transition: color var(--os-motion-duration-base);
      display: flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
    }
    .ofm-search-wrap:focus-within .ofm-search-icon,
    .ofm-search-wrap:has(.ofm-search-input:not(:placeholder-shown)) .ofm-search-icon {
      color: var(--fm-primary);
    }
    .ofm-search-clear {
      position: absolute;
      inset-inline-end: 28px;
      inset-block-start: 50%;
      transform: translateY(-50%);
      color: var(--fm-text-muted);
      cursor: pointer;
      display: none;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      background: transparent;
      border: 0;
      padding: 0;
      transition: color var(--os-motion-duration-base);
    }
    .ofm-search-clear:hover {
      color: var(--fm-text);
    }
    .ofm-search-wrap:has(.ofm-search-input:not(:placeholder-shown)) .ofm-search-clear {
      display: flex;
    }
    .ofm-search-filter-btn {
      position: absolute;
      inset-inline-end: 8px;
      inset-block-start: 50%;
      transform: translateY(-50%);
      color: var(--fm-text-muted);
      cursor: pointer;
      display: none;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      background: transparent;
      border: 0;
      padding: 0;
      transition: color var(--os-motion-duration-base);
    }
    .ofm-search-filter-btn:hover,
    .ofm-search-filter-btn[data-active="true"] {
      color: var(--fm-primary);
    }
    .ofm-search-wrap:focus-within .ofm-search-filter-btn,
    .ofm-search-wrap:has(.ofm-search-input:not(:placeholder-shown)) .ofm-search-filter-btn {
      display: flex;
    }
    .ofm-search-filter-menu {
      position: absolute;
      inset-block-start: 36px;
      inset-inline-end: 0;
      inline-size: 200px;
      background: rgba(15, 15, 25, 0.95);
      border: 1px solid var(--fm-border);
      border-radius: var(--os-radius-sm);
      box-shadow: var(--os-shadow-lg);
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      z-index: 1000;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
    }
    .ofm-search-filter-menu[hidden] {
      display: none !important;
    }
    .ofm-filter-section-title {
      font-size: var(--os-text-xs);
      font-weight: 700;
      color: var(--fm-text-muted);
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-block-end: 4px;
    }
    .ofm-filter-option {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: var(--os-text-sm);
      color: var(--fm-text);
      cursor: pointer;
      padding: 4px 6px;
      border-radius: var(--os-radius-xs);
      transition: background var(--os-motion-duration-fast);
    }
    .ofm-filter-option:hover {
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .ofm-filter-option input[type="radio"],
    .ofm-filter-option input[type="checkbox"] {
      accent-color: var(--fm-primary);
      cursor: pointer;
    }
    .ofm-filter-separator {
      height: 1px;
      background: var(--fm-border);
      margin: 4px 0;
    }
    /* Toolbar Segmented Controls */
    .ofm-toolbar-controls {
      display: flex;
      gap: 4px;
      align-items: center;
      border-inline-start: 1px solid var(--fm-border);
      padding-inline-start: 12px;
    }
    .ofm-toolbar-btn {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-xs);
      color: var(--fm-text-muted);
      inline-size: 32px;
      block-size: 32px;
      display: grid;
      place-items: center;
      cursor: pointer;
      font-size: var(--os-text-sm);
      transition: background var(--os-motion-duration-base), color var(--os-motion-duration-base);
    }
    .ofm-toolbar-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--fm-text);
    }
    .ofm-toolbar-btn[data-active="true"] {
      background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      color: var(--fm-primary);
    }
    /* Right Pane Tabs Selector */
    .ofm-right-tabs {
      display: flex;
      border-block-end: 1px solid var(--fm-border);
      background: color-mix(in srgb, var(--os-scrim-color) 15%, transparent);
      padding: 4px;
      gap: 4px;
    }
    .ofm-right-tab {
      flex: 1;
      border: 0;
      background: transparent;
      color: var(--fm-text-muted);
      font-size: var(--os-text-xs);
      padding: 6px;
      border-radius: var(--os-radius-xs);
      cursor: pointer;
      text-align: center;
      transition: background var(--os-motion-duration-base), color var(--os-motion-duration-base);
    }
    .ofm-right-tab:hover {
      background: color-mix(in srgb, var(--os-text-primary) 4%, transparent);
      color: var(--fm-text);
    }
    .ofm-right-tab[data-active="true"] {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--fm-text);
      font-weight: 600;
    }
    .ofm-right-content-wrap {
      flex: 1 1 auto;
      min-block-size: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    /* File Manager Tab Bar Styling inside title bar */
    .ofm-tabs-root {
      min-inline-size: 0;
      flex: 1 1 auto;
      display: flex;
      align-items: stretch;
      overflow: hidden;
      height: 100%;
    }
    .ofm-tabs-list {
      min-inline-size: 0;
      flex: 1 1 auto;
      display: flex;
      align-items: stretch;
      gap: 2px;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: none;
    }
    .ofm-tabs-list::-webkit-scrollbar {
      display: none;
    }
    .ofm-tab-row {
      position: relative;
      flex: 0 0 auto;
      min-inline-size: 120px;
      max-inline-size: 200px;
      display: flex;
      align-items: center;
      height: 100%;
    }
    .ofm-tab {
      flex: 1 1 auto;
      min-inline-size: 0;
      height: 100%;
      padding-inline: 12px 32px;
      border: 0;
      background: transparent;
      color: var(--fm-text-muted);
      font-size: var(--os-tab-size);
      display: flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      border-block-end: 2px solid transparent;
      transition: background var(--os-motion-duration-base), color var(--os-motion-duration-base);
    }
    .ofm-tab:hover {
      background: color-mix(in srgb, var(--os-text-primary) 4%, transparent);
      color: var(--fm-text);
    }
    .ofm-tab[data-active="true"] {
      color: var(--fm-text);
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border-block-end-color: var(--fm-primary);
    }
    .ofm-tab-icon {
      font-size: var(--os-text-base);
      color: #f3a638;
    }
    .ofm-tab-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      text-align: start;
    }
    .ofm-tab-close {
      position: absolute;
      inset-inline-end: 6px;
      inset-block-start: 50%;
      transform: translateY(-50%);
      width: 20px;
      height: 20px;
      border: 0;
      border-radius: var(--os-radius-xs);
      background: transparent;
      color: inherit;
      opacity: 0.6;
      display: grid;
      place-items: center;
      cursor: pointer;
      transition: background var(--os-motion-duration-base), opacity var(--os-motion-duration-base);
    }
    .ofm-tab-close:hover {
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      opacity: 1;
    }
  `;
  constructor(config) {
    super({
      appId: "org.appmage.Files",
      tabsEnabled: true,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      ...config
    });
    this.applyStyles("OsFileManagerApp-style", this.constructor.styles);
    this.setupCrashRecovery();
    // Load saved configuration (untrusted data: sanitized, never throws)
    const savedConfig = readFilesConfig(globalThis.localStorage);
    const safeStorage = {
      get: key => { try { return localStorage.getItem(key); } catch { return null; } }
    };
    this.destroyed = false;
    // Layout configuration state
    this.viewMode = savedConfig.viewMode; // icon | grid | tree
    this.showHidden = savedConfig.showHidden;
    this.sidebarExpanded = savedConfig.sidebarExpanded;
    this.previewExpanded = savedConfig.previewExpanded;
    // Column widths the user dragged (null: proportional defaults). fitColumns() turns them into shown widths.
    this.columnsSetByUser = savedConfig.columnsSetByUser;
    this.sidebarWidth = savedConfig.sidebarWidth;
    this.previewWidth = savedConfig.previewWidth;
    this.previewWide = savedConfig.previewWide;
    this.activeRightTab = savedConfig.activeRightTab; // preview | properties
    // Tab State
    this._tabs = [];
    this.activeTabId = null;
    const startPath = this.launchIntent.file;
    const newTabRecord = tabPath => ({ id: `tab-${crypto.randomUUID()}`, path: tabPath, history: [tabPath], historyIndex: 0, selectedItems: [], customTitle: null });
    if (startPath) {
      const firstTab = newTabRecord(startPath);
      this._tabs = [firstTab];
      this.activeTabId = firstTab.id;
    } else if (savedConfig.tabs.length > 0) {
      this._tabs = savedConfig.tabs.map(t => ({ id: t.id, path: t.path, history: [t.path], historyIndex: 0, selectedItems: [], customTitle: t.customTitle }));
      this.activeTabId = savedConfig.activeTabId || this._tabs[0].id;
    } else {
      const firstTab = newTabRecord(safeStorage.get("appmage.files.lastPath") || "~");
      this._tabs = [firstTab];
      this.activeTabId = firstTab.id;
    }
    this.activeSearchId = null;
    this._workspaceLoadId = 0;
    this.workspaceLoadState = { tabId: null, directoryPath: null, loadId: 0, phase: "not-ready", entryCount: null };
    this.searchQuery = "";
    this.searchResults = [];
    this.searchMode = "name"; // "name" | "content"
    this.searchRecursive = true;
    // Panel expansion states
    this.terminalExpanded = savedConfig.terminalExpanded;
    this.terminalHeight = savedConfig.terminalHeight;
    // Component instances
    this.sidebar = null;
    this.browser = null;
    this.breadcrumbs = null;
    this.previewPanel = null;
    this.propertiesPanel = null;
    this.statusBar = null;
    this.terminalPanel = null;
    // Passive state/observers exist before managed helper registration. Native
    // listing, watching and PTY work remain in operational initialization.
    this.model = new FilesModel({ app: this, isLive: () => !this.destroyed });
    this.model.search = this.searchModel = new FilesSearchModel(this.model);
    this.fileTasks = new FileTaskTracker({ rpc: (method, params) => this.rpc(method, params), socket: this.appClient?.rpcClient?.socket, log: this.log,
      onChange: () => { if (this.fileTasks.last && this.fileTasks.last !== this._spaceTask) { this._spaceTask = this.fileTasks.last; void this.refreshSpace(); } this.statusBar?.setTasks?.(this.fileTasks.active, this.fileTasks.last, this.fileTasks.uploading); this.applicationContract?.notify?.("files.state"); } });
    // Bind socket events
    this.setupSocketListeners();
  }
  // Active Tab property proxy getters and setters
  get currentTab() {
    return this._tabs.find(t => t.id === this.activeTabId) || this._tabs[0];
  }
  get currentPath() {
    return this.currentTab?.path || "~";
  }
  set currentPath(val) {
    if (this.currentTab) {
      this.currentTab.path = val;
    }
  }
  get history() {
    return this.currentTab?.history || ["~"];
  }
  set history(val) {
    if (this.currentTab) {
      this.currentTab.history = val;
    }
  }
  get historyIndex() {
    return this.currentTab?.historyIndex ?? 0;
  }
  set historyIndex(val) {
    if (this.currentTab) {
      this.currentTab.historyIndex = val;
    }
  }
  get selectedItems() {
    return this.currentTab?.selectedItems || [];
  }
  set selectedItems(val) {
    if (this.currentTab) {
      this.currentTab.selectedItems = val;
    }
  }
  saveLayoutConfig() {
    const config = {
      viewMode: this.viewMode,
      showHidden: this.showHidden,
      sidebarExpanded: this.sidebarExpanded,
      previewExpanded: this.previewExpanded,
      columnsSetByUser: this.columnsSetByUser === true,
      sidebarWidth: this.sidebarWidth ?? null,
      previewWidth: this.previewWidth ?? null,
      previewWide: this.previewWide,
      activeRightTab: this.activeRightTab,
      activeTabId: this.activeTabId,
      tabs: this._tabs.map(t => ({ id: t.id, path: t.path, customTitle: t.customTitle || null })),
      terminalExpanded: this.terminalExpanded,
      terminalHeight: this.terminalHeight
    };
    try { localStorage.setItem("appmage.files.config", JSON.stringify(config)); } catch { /* storage unavailable: the layout lasts for this session only */ }
  }
  /** Until this has finished once, Files has not started: a failure then is shown in the window, never only logged. */
  async initialize() {
    try { await this._startUp(); }
    catch (error) {
      this.log.error("Files did not start", { code: error?.code, error: error?.message });
      if (!this.destroyed) this.showCrashScreen();
      throw error;
    }
  }
  async _startUp() {
    this.createShell();
    this.setWindowTitle(this.t("Files"));
    // Enforce default start within user Home if the saved/default path
    // doesn't exist or isn't accessible -- e.g. a path saved to
    // localStorage (scoped to this browser origin, not to any one OS
    // account) from a previously-used account on this same machine, which
    // the current user has no permission to read.
    // The check runs while the parts mount instead of before them; the fallback only
    // has to land before the first listing (updateWorkspace), which waits for it.
    const startPathOk = this.rpc("FileManagerRpc.listDirectory", { directoryPath: this.currentPath }).then(() => true, () => false);
    const settleStartPath = async () => {
      if (await startPathOk) return;
      if (this.currentTab) {
        this.currentTab.path = "~";
        this.currentTab.history = ["~"];
        this.currentTab.historyIndex = 0;
      }
      // Drop the stale saved path so a fresh launch doesn't repeat this
      // same failed round-trip every time -- saveState() (triggered on
      // navigation/close) will persist the corrected "~" path instead.
      try { localStorage.removeItem("appmage.files.lastPath"); } catch { /* storage unavailable */ }
    };
    // Bind standard parent add tab button
    this.enableAddTab(() => this.run("files.tab.new"));
    // Build the File Manager structure
    const fmRoot = this.el("div", "ofm-root");
    this.workspaceHost.appendChild(fmRoot);
    // 1. Navigation Toolbar
    // .os-toolbar so a phone-sized window collapses the secondary controls behind "More".
    const toolbar = this.el("div", "ofm-toolbar os-toolbar");
    const navDiv = this.el("div", "ofm-nav-buttons");
    this.backBtn = this.button("ofm-nav-btn", '<i class="bi bi-arrow-left"></i>', () => this.run("files.history.go", { direction: "back" }));
    this.forwardBtn = this.button("ofm-nav-btn", '<i class="bi bi-arrow-right"></i>', () => this.run("files.history.go", { direction: "forward" }));
    this.upBtn = this.button("ofm-nav-btn", '<i class="bi bi-arrow-up"></i>', () => this.navigateUp());
    this.refreshBtn = this.button("ofm-nav-btn", '<i class="bi bi-arrow-clockwise"></i>', () => this.run("files.refresh"));
    this.backBtn.title = this.t("Back");
    this.forwardBtn.title = this.t("Forward");
    this.upBtn.title = this.t("Up");
    this.refreshBtn.title = this.t("Refresh");
    this.backBtn.disabled = this.historyIndex <= 0;
    this.forwardBtn.disabled = this.historyIndex >= this.history.length - 1;
    navDiv.append(this.backBtn, this.forwardBtn, this.upBtn, this.refreshBtn);
    // Breadcrumbs container
    const breadcrumbsHost = this.el("div", "", "");
    breadcrumbsHost.style.flex = "1 1 auto";
    breadcrumbsHost.style.minWidth = "0";
    // Search Bar
    const searchWrap = this.el("div", "ofm-search-wrap");
    this.searchInput = this.el("input", "ofm-search-input");
    this.searchInput.type = "text";
    this.searchInput.placeholder = this.t("Search files...");
    this.searchInput.addEventListener("input", () => {
      clearTimeout(this._searchInputTimer);
      this._searchInputTimer = setTimeout(() => this.handleSearchInput(this.searchInput.value), 180);
    });
    this.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        this.searchInput.value = "";
        this.searchInput.blur();
        this.handleSearchInput("");
      }
    });
    const searchIcon = this.el("i", "bi bi-search ofm-search-icon");
    const searchClear = this.button("ofm-search-clear", '<i class="bi bi-x-circle-fill"></i>', () => {
      this.searchInput.value = "";
      this.handleSearchInput("");
    });
    searchClear.title = this.t("Clear Search");
    this.filterBtn = this.button("ofm-search-filter-btn", '<i class="bi bi-funnel"></i>', (e) => {
      e.stopPropagation();
      this.toggleSearchFilterMenu();
    });
    this.filterBtn.title = this.t("Search Options");
    this.filterMenu = this.el("div", "ofm-search-filter-menu");
    this.filterMenu.hidden = true;
    const modeTitle = this.el("div", "ofm-filter-section-title", this.t("Search Target"));
    const nameOption = this.el("label", "ofm-filter-option");
    const nameRadio = this.el("input");
    nameRadio.type = "radio";
    nameRadio.name = "searchMode";
    nameRadio.value = "name";
    nameRadio.checked = this.searchMode === "name";
    this.searchNameRadio = nameRadio;
    nameRadio.addEventListener("change", () => {
      this.searchMode = "name";
      this.handleSearchInput(this.searchInput.value);
    });
    nameOption.append(nameRadio, this.el("span", "", this.t("File Name")));
    const contentOption = this.el("label", "ofm-filter-option");
    const contentRadio = this.el("input");
    contentRadio.type = "radio";
    contentRadio.name = "searchMode";
    contentRadio.value = "content";
    contentRadio.checked = this.searchMode === "content";
    this.searchContentRadio = contentRadio;
    contentRadio.addEventListener("change", () => {
      this.searchMode = "content";
      this.handleSearchInput(this.searchInput.value);
    });
    contentOption.append(contentRadio, this.el("span", "", this.t("File Content")));
    const filterSeparator = this.el("div", "ofm-filter-separator");
    const recursiveOption = this.el("label", "ofm-filter-option");
    const recursiveCheckbox = this.el("input");
    recursiveCheckbox.type = "checkbox";
    recursiveCheckbox.checked = this.searchRecursive;
    this.searchRecursiveCheckbox = recursiveCheckbox;
    recursiveCheckbox.addEventListener("change", () => {
      this.searchRecursive = recursiveCheckbox.checked;
      this.handleSearchInput(this.searchInput.value);
    });
    recursiveOption.append(recursiveCheckbox, this.el("span", "", this.t("Search subfolders")));
    this.filterMenu.append(modeTitle, nameOption, contentOption, filterSeparator, recursiveOption);
    searchWrap.append(this.searchInput, searchIcon, searchClear, this.filterBtn, this.filterMenu);
    // Inline segmented controls for views and panels
    const controlsDiv = this.el("div", "ofm-toolbar-controls");
    this.btnViewIcon = this.button("ofm-toolbar-btn", '<i class="bi bi-grid-fill"></i>', () => this.run("files.view.set", { mode: "icon" }));
    this.btnViewGrid = this.button("ofm-toolbar-btn", '<i class="bi bi-list-task"></i>', () => this.run("files.view.set", { mode: "grid" }));
    this.btnViewTree = this.button("ofm-toolbar-btn", '<i class="bi bi-diagram-3-fill"></i>', () => this.run("files.view.set", { mode: "tree" }));
    // Icon-only view buttons say what they do (tooltip and screen reader name).
    this.btnViewIcon.title = this.t("Icon view");
    this.btnViewGrid.title = this.t("List view");
    this.btnViewTree.title = this.t("Tree view");
    this.btnSort = this.button("ofm-toolbar-btn", '<i class="bi bi-sort-down"></i>', (e) => this.showSortMenu(e));
    this.btnSort.title = this.t("Sort Options");
    this.btnToggleHidden = this.button("ofm-toolbar-btn", '<i class="bi bi-eye"></i>', () => this.run("files.hidden.set", { show: !this.showHidden }));
    this.btnToggleHidden.title = this.t("Show Hidden Files");
    this.btnTogglePreview = this.button("ofm-toolbar-btn", '<i class="bi bi-layout-sidebar-reverse"></i>', () => this.run("files.panels.set", { preview: !this.previewExpanded }));
    this.btnTogglePreview.title = this.t("Toggle Preview Panel");
    controlsDiv.append(this.btnViewIcon, this.btnViewGrid, this.btnViewTree, this.btnSort, this.btnToggleHidden, this.btnTogglePreview);
    this.btnSort.setAttribute("data-os-adaptive", "secondary");
    this.btnToggleHidden.setAttribute("data-os-adaptive", "secondary");
    this.btnTogglePreview.setAttribute("data-os-adaptive", "desktop-only");
    this.updateToolbarButtons();
    toolbar.append(navDiv, breadcrumbsHost, searchWrap, controlsDiv);
    fmRoot.appendChild(toolbar);
    // 2. Middle Row split (Sidebar, Browser, Preview/Properties)
    const midRow = this.el("div", "ofm-workspace-container");
    fmRoot.appendChild(midRow);
    this.workspaceRow = midRow;
    this.sidebarPane = this.el("div", "ofm-pane ofm-sidebar-pane");
    const divider1 = this.el("div", "ofm-divider");
    this.browserPane = this.el("div", "ofm-pane ofm-browser-pane");
    const divider2 = this.el("div", "ofm-divider");
    this.sidebarDivider = divider1;
    this.previewDivider = divider2;
    this.previewPane = this.el("div", "ofm-pane ofm-preview-pane");
    midRow.append(this.sidebarPane, divider1, this.browserPane, divider2, this.previewPane);
    // On a phone the places become a drawer and the preview steps out.
    this.sidebarPane.setAttribute("data-os-adaptive", "sidebar");
    divider1.setAttribute("data-os-adaptive", "splitter");
    divider2.setAttribute("data-os-adaptive", "splitter");
    this.previewPane.setAttribute("data-os-adaptive", "aside");
    this.applyColumns();
    // The columns follow the window: a narrower window shrinks, then hides, the preview pane before anything scrolls sideways.
    if (typeof ResizeObserver === "function") {
      this._columnsObserver = new ResizeObserver(() => this.applyColumns());
      this._columnsObserver.observe(midRow);
    }
    // Right Pane Tab Selectors
    this.rightTabsHost = this.el("div", "ofm-right-tabs");
    this.rightTabPreview = this.button("ofm-right-tab", this.t("Preview"), () => this.run("files.panels.set", { rightTab: "preview" }));
    this.rightTabPreview.id = "right-tab-preview";
    this.rightTabProperties = this.button("ofm-right-tab", this.t("Properties"), () => this.run("files.panels.set", { rightTab: "properties" }));
    this.rightTabProperties.id = "right-tab-properties";
    this.rightTabsHost.append(this.rightTabPreview, this.rightTabProperties);
    this.previewPane.appendChild(this.rightTabsHost);
    this.previewContentWrap = this.el("div", "ofm-right-content-wrap");
    this.propertiesContentWrap = this.el("div", "ofm-right-content-wrap");
    this.previewPane.append(this.previewContentWrap, this.propertiesContentWrap);
    // 3. Embedded Bottom Drawer
    this.bottomDrawer = this.el("div", "ofm-bottom-drawer");
    this.bottomDrawer.dataset.collapsed = String(!this.terminalExpanded);
    this.bottomDrawer.style.blockSize = this.terminalExpanded ? `${this.terminalHeight}px` : "0px";
    const termDivider = this.el("div", "ofm-terminal-divider");
    this.bottomDrawer.appendChild(termDivider);
    this.terminalHost = this.el("div", "", "");
    this.terminalHost.style.flex = "1 1 auto";
    this.terminalHost.style.display = "flex";
    this.terminalHost.style.flexDirection = "column";
    this.terminalHost.style.minHeight = "0";
    this.bottomDrawer.appendChild(this.terminalHost);
    fmRoot.appendChild(this.bottomDrawer);
    // Bind divider resizers (including terminal)
    this.setupResizers(divider1, divider2, termDivider);
    // 4. Status Bar
    this.statusBarHost = this.el("div");
    fmRoot.appendChild(this.statusBarHost);
    // Create Sub-components
    try {
      // The parts are independent while they mount (the panels use the browser only
      // from later events), so they mount together: the sidebar's places and drives and the
      // browser's sync state no longer wait for each other (about 400 ms of a cold open).
      // Each module URL stays a literal: app sync reads them to find this app's files.
      [this.breadcrumbs, this.sidebar, this.browser, this.previewPanel, this.propertiesPanel, this.statusBar] = await Promise.all([
        this.createManagedComponent("FileBreadcrumbs", breadcrumbsHost, { module: new URL("./FileBreadcrumbs.js", import.meta.url).href, app: this }),
        this.createManagedComponent("FileSidebar", this.sidebarPane, { module: new URL("./FileSidebar.js", import.meta.url).href, app: this }),
        this.createManagedComponent("FileBrowser", this.browserPane, { module: new URL("./FileBrowser.js", import.meta.url).href, app: this }, false),
        this.createManagedComponent("FilePreviewPanel", this.previewContentWrap, { module: new URL("./FilePreviewPanel.js", import.meta.url).href, app: this }),
        this.createManagedComponent("FilePropertiesPanel", this.propertiesContentWrap, { module: new URL("./FilePropertiesPanel.js", import.meta.url).href, app: this }),
        this.createManagedComponent("FileStatusBar", this.statusBarHost, { module: new URL("./FileStatusBar.js", import.meta.url).href, app: this }),
      ]);
      this.browser.setViewMode(this.viewMode);
    } catch (err) {
      this.log.error("Failed to construct file-manager component subtree:", err);
    }
    // Set active right panel tab
    this.setRightTab(this.activeRightTab);
    await settleStartPath();
    // Bind watches on current path
    this.rpc("FileManagerRpc.watchDirectory", { directoryPath: this.currentPath }).catch(() => {});
    // Initial renders
    await this.updateWorkspace();
    this.updateTabs();
    this.registerHotkeys();
    this.refreshMenu();
    // Close search filter menu when clicking outside
    this._onWindowPointerDownForSearchFilter = (e) => {
      if (this.filterMenu && !this.filterMenu.hidden) {
        if (!this.filterMenu.contains(e.target) && !this.filterBtn.contains(e.target)) {
          this.toggleSearchFilterMenu(false);
        }
      }
    };
    window.addEventListener("pointerdown", this._onWindowPointerDownForSearchFilter);
    await super.initialize();
    this._started = true;
    document.getElementById?.("ofm-crash-screen")?.remove();   // a stray failure on the way did not stop the start
    // Copies that were started earlier, or by the Assistant, go on without this window: show them here too.
    void this.fileTasks.start();
    // Auto-restore terminal if it was expanded in the previous session
    if (this.terminalExpanded) {
      this.terminalExpanded = false; // the drawer reports itself open only once its own shell exists
      await this.toggleTerminal(true).catch(error => this.log.error("Failed to restore the embedded terminal drawer:", error));
    }
  }
  /** Run a contract command; waits out a still-settling command and rethrows real failures. */
  async execute(id, input = {}) {
    const deadline = Date.now() + 3000;
    for (;;) {
      try { return await this.applicationContract.execute(id, input); }
      catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        throw error;
      }
    }
  }

  /** Fire-and-forget form for event handlers: a failure is told to the person, logged and recorded, never thrown into the DOM event. */
  run(id, input = {}) {
    return this.execute(id, input).catch(error => {
      this.log.warn("Files command failed", { commandId: id, code: error.code, message: error.message });
      this.lastCommandError = error;
      // Overtaken by the person's next step (another folder, another tab): nothing to tell.
      if (error.code !== "STALE_TARGET") this.tellFailure(error, /^files\.(?:navigate|history\.go|refresh)$/u.test(id) ? this.t("The folder could not be opened.") : undefined);
      return null;
    });
  }

  /** Print from the menu: says where a document is printed, and why a file could not be. */
  async printFiles(paths) {
    const say = (text, type) => this.appClient?.notifier?.toast?.(text, { type });
    try {
      const { openedInApp } = await this.execute("files.entry.print", { paths });
      if (openedInApp) say(this.t("“{name}” opens in its app. Print it there.", { name: path.basename(paths[0]) }), "info");
    } catch (error) {
      this.log.warn("Files could not print", { code: error?.code, message: error?.message });
      say(this.t(error?.code === "CANNOT_PRINT" ? "This can't be printed from Files. Open it in its app and print it there." : "The file could not be printed."), "warning");
    }
  }

  /**
   * A copy, move or deletion the person asked for: starts it, then follows it for as long as it takes. The window stays
   * usable, and the folder view and the failure message come when the task has really ended.
   * Resolves once the task is running; throws when it could not start.
   */
  async startFileTask(kind, input, title) {
    const start = { delete: "deleteEntries", compress: "compress", extract: "extract" }[kind] || "transfer";
    const started = await this.model[start](input);
    if (!started.taskId) throw this.model.taskError(null);
    void this.fileTasks.waitFor(started.taskId).then(async task => {
      if (!task || this.destroyed) return;
      await this.refreshWorkspace();
      if (task.status === "failed") await this.browser?.reportFailure(title, this.model.taskError(task));
    }).catch(error => this.log.warn("The end of a file task could not be shown", { error: error?.message }));
    return started;
  }

  /** The person's click on a disk or its Eject button; what went wrong is said in a dialog, never only logged. */
  async useDisk(action, disk) {
    try {
      const result = await this.execute(`files.disk.${action}`, { disk: disk.id });
      const folder = (result?.result ?? result)?.path;
      if (action === "open" && folder) await this.navigateTo(folder);
      return true;
    } catch (error) {
      this.log.warn("A disk could not be used", { action, code: error?.answer?.code || error?.code });
      const t = (key, params) => this.t(key, params);
      const title = action === "eject" ? t("{name} was not ejected", { name: mediaName(t, disk) }) : t("{name} could not be opened", { name: mediaName(t, disk) });
      await this.browser?.reportFailure(title, { message: mediaReason(t, error?.answer || { code: error?.details?.reason || error?.reason }) });
      return false;
    }
  }
  /** A disk was ejected or pulled out: no tab stays in a folder that is gone. */
  leaveFolders(gone) {
    const inside = place => gone.some(root => place === root || String(place).startsWith(`${root}/`));
    for (const tab of this._tabs) if (tab.id !== this.activeTabId && inside(tab.path)) Object.assign(tab, { path: "~", history: ["~"], historyIndex: 0, selectedItems: [] });
    if (inside(this.currentPath)) void this.navigateTo("~");
    else this.updateTabs?.();
  }

  /** The width the three columns share: the workspace row, or the window before it is laid out. */
  columnsWidth() {
    return this.workspaceRow?.clientWidth || globalThis.innerWidth || 1000;
  }
  /** Size and show the columns for the current window (fitColumns: no horizontal scrollbar at any width). */
  applyColumns() {
    if (!this.sidebarPane || !this.previewPane) return null;
    const fit = fitColumns({
      width: this.columnsWidth(), sidebar: this.sidebarWidth, preview: this.previewWidth,
      sidebarOpen: this.sidebarExpanded, previewOpen: this.previewExpanded, previewWide: this.previewWide
    });
    this.sidebarPane.hidden = !this.sidebarExpanded;
    this.previewPane.hidden = !fit.previewShown;
    if (this.sidebarDivider) this.sidebarDivider.hidden = !this.sidebarExpanded;
    if (this.previewDivider) this.previewDivider.hidden = !fit.previewShown;
    this.sidebarPane.style.flex = `0 0 ${fit.sidebar}px`;
    if (fit.previewShown) this.previewPane.style.flex = `0 0 ${fit.preview}px`;
    // The user still wants the pane; only this window is too narrow for it right now.
    this.previewPane.dataset.autoCollapsed = String(this.previewExpanded && !fit.previewShown);
    return fit;
  }
  setupResizers(divider1, divider2, termDivider) {
    // Sidebar Resizer
    divider1.addEventListener("pointerdown", event => {
      event.preventDefault();
      divider1.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startWidth = this.sidebarPane.offsetWidth;
      const dir = getComputedStyle(this.workspaceRow || document.documentElement).direction === "rtl" ? -1 : 1;
      const onPointerMove = e => {
        const deltaX = (e.clientX - startX) * dir;
        const { min, max } = dragLimit("sidebar", { width: this.columnsWidth(), preview: this.previewPane.hidden ? 0 : this.previewPane.offsetWidth });
        this.sidebarWidth = Math.round(Math.max(min, Math.min(max, startWidth + deltaX)));
        this.columnsSetByUser = true;
        this.applyColumns();
      };
      const onPointerUp = e => {
        divider1.releasePointerCapture(e.pointerId);
        divider1.removeEventListener("pointermove", onPointerMove);
        divider1.removeEventListener("pointerup", onPointerUp);
        this.saveLayoutConfig();
      };
      divider1.addEventListener("pointermove", onPointerMove);
      divider1.addEventListener("pointerup", onPointerUp);
    });
    // Preview Resizer
    divider2.addEventListener("pointerdown", event => {
      event.preventDefault();
      divider2.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startWidth = this.previewPane.offsetWidth;
      const dir = getComputedStyle(this.workspaceRow || document.documentElement).direction === "rtl" ? -1 : 1;
      const onPointerMove = e => {
        const deltaX = (e.clientX - startX) * dir;
        const { min, max } = dragLimit("preview", { width: this.columnsWidth(), sidebar: this.sidebarPane.hidden ? 0 : this.sidebarPane.offsetWidth });
        this.previewWidth = Math.round(Math.max(min, Math.min(max, startWidth - deltaX)));
        this.previewWide = false;
        this.columnsSetByUser = true;
        this.applyColumns();
      };
      const onPointerUp = e => {
        divider2.releasePointerCapture(e.pointerId);
        divider2.removeEventListener("pointermove", onPointerMove);
        divider2.removeEventListener("pointerup", onPointerUp);
        this.saveLayoutConfig();
      };
      divider2.addEventListener("pointermove", onPointerMove);
      divider2.addEventListener("pointerup", onPointerUp);
    });
    // Terminal Resizer
    if (termDivider) {
      termDivider.addEventListener("pointerdown", event => {
        event.preventDefault();
        termDivider.setPointerCapture(event.pointerId);
        const startY = event.clientY;
        const startHeight = this.bottomDrawer.offsetHeight;
        // Temporarily disable CSS transitions during dragging for perfectly smooth feedback
        this.bottomDrawer.style.transition = "none";
        const onPointerMove = e => {
          const deltaY = e.clientY - startY;
          // Dragging upwards (negative deltaY) increases the height
          const newHeight = Math.max(100, Math.min(600, startHeight - deltaY));
          this.bottomDrawer.style.blockSize = `${newHeight}px`;
        };
        const onPointerUp = e => {
          termDivider.releasePointerCapture(e.pointerId);
          termDivider.removeEventListener("pointermove", onPointerMove);
          termDivider.removeEventListener("pointerup", onPointerUp);
          // Re-enable transition for toggles
          this.bottomDrawer.style.transition = "block-size 0.25s ease";
          this.terminalHeight = this.bottomDrawer.offsetHeight;
          this.saveLayoutConfig();
        };
        termDivider.addEventListener("pointermove", onPointerMove);
        termDivider.addEventListener("pointerup", onPointerUp);
      });
    }
  }
  setRightTab(tabName) {
    this.activeRightTab = tabName;
    this.saveLayoutConfig();
    if (this.rightTabPreview && this.rightTabProperties) {
      this.rightTabPreview.setAttribute("data-active", String(tabName === "preview"));
      this.rightTabProperties.setAttribute("data-active", String(tabName === "properties"));
    }
    if (this.previewContentWrap && this.propertiesContentWrap) {
      this.previewContentWrap.style.display = tabName === "preview" ? "flex" : "none";
      this.propertiesContentWrap.style.display = tabName === "properties" ? "flex" : "none";
    }
  }
  updateToolbarButtons() {
    if (this.btnViewIcon) this.btnViewIcon.setAttribute("data-active", String(this.viewMode === "icon"));
    if (this.btnViewGrid) this.btnViewGrid.setAttribute("data-active", String(this.viewMode === "grid"));
    if (this.btnViewTree) this.btnViewTree.setAttribute("data-active", String(this.viewMode === "tree"));
    if (this.btnToggleHidden) this.btnToggleHidden.setAttribute("data-active", String(this.showHidden));
    if (this.btnTogglePreview) this.btnTogglePreview.setAttribute("data-active", String(this.previewExpanded));
  }
  changeViewMode(mode) {
    this.viewMode = mode;
    this.browser.setViewMode(mode);
    this.updateToolbarButtons();
    this.saveLayoutConfig();
    this.refreshMenu();
  }
  async showSortMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    const rect = this.btnSort.getBoundingClientRect();
    const menuModel = [
      { label: this.t("Name"), type: "checkbox", checked: this.browser?.sortBy === "name", action: "sort_name", _fn: () => this.setBrowserSort("name") },
      { label: this.t("Size"), type: "checkbox", checked: this.browser?.sortBy === "size", action: "sort_size", _fn: () => this.setBrowserSort("size") },
      { label: this.t("Type"), type: "checkbox", checked: this.browser?.sortBy === "type", action: "sort_type", _fn: () => this.setBrowserSort("type") },
      { label: this.t("Date Modified"), type: "checkbox", checked: this.browser?.sortBy === "date", action: "sort_date", _fn: () => this.setBrowserSort("date") },
      { type: "separator" },
      { label: this.t("Reverse Order"), type: "checkbox", checked: this.browser?.sortOrder === "desc", action: "sort_reverse", _fn: () => this.toggleBrowserSortOrder() }
    ];
    // The menu is this app's own transient surface; its outcome is the closed result of THAT handle (the existing
    // TransientSurfaceClient routes it by exact request id and generation and cleans up), like the tab context menu in the shell base.
    const actions = new Map();
    for (const menuItem of menuModel) if (menuItem._fn) actions.set(menuItem.action, menuItem._fn);
    const windowInstanceId = new URLSearchParams(location.search).get("windowInstanceId");
    const tabId = this.activeTabId;
    let handle;
    try {
      handle = await this.transients.open({
        component: "context_menu",
        lane: "interactive",
        source: { appId: this.config.appId, windowInstanceId, coordinateSpace: "window" },
        anchor: { x: rect.left, y: rect.bottom, width: 0, height: 0 },
        placement: "bottom-start",
        behavior: { keyboard: "navigation", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: false },
        props: { type: "sort", items: menuModel.map(({ _fn, ...rest }) => rest), appId: this.config.appId }
      });
    } catch (error) {
      this.log.warn("Unable to open the sort menu", { code: error?.code });
      return;
    }
    const result = await handle.closed;
    // only an action of this exact menu, on the same tab of the same window, runs the existing sort executor
    if (result?.reason !== "action") return;
    if (this.destroyed || this.activeTabId !== tabId) return;
    if (new URLSearchParams(location.search).get("windowInstanceId") !== windowInstanceId) return;
    const fn = actions.get(result.action);
    // the promise settles with the sort executor itself; run() already turns a refusal into a logged null
    return typeof fn === "function" ? await fn() : null;
  }
  setupSocketListeners() {
    const socket = this.appClient?.rpcClient?.socket;
    if (!socket) return;
    // Direct watch trigger
    let lastChangeTime = 0;
    this._directoryChangedHandler = ({ directoryPath, event, itemPath }) => {
      if (this.searchModel?.current) return; // search owns the browser until clear/navigation
      if (directoryPath === this.currentPath) {
        if (itemPath) this.browser?.previews?.forget(itemPath);
        if (event === "change") {
          // Ignore log files and temp files to avoid infinite loops
          if (itemPath && (itemPath.endsWith(".log") || itemPath.includes("uwsm-start") || itemPath.includes(".temp"))) {
            return;
          }
          // Throttle change events to at most once per 2 seconds
          const now = Date.now();
          if (now - lastChangeTime < 2000) {
            // The last change counts too: without it the list would keep showing the state before.
            this._lateRefresh ||= setTimeout(() => { this._lateRefresh = null; lastChangeTime = Date.now(); if (directoryPath === this.currentPath && !this.searchModel?.current) this.refreshWorkspace(); }, 2000 - (now - lastChangeTime));
            return;
          }
          lastChangeTime = now;
        }
        this.refreshWorkspace();
      }
    };
    socket.on("directory-changed", this._directoryChangedHandler);
    // Search streaming results
    this._searchResultChunkHandler = ({ searchId, matches }) => {
      this.searchModel?.accept("chunk", { searchId, matches });
    };
    socket.on("search-result-chunk", this._searchResultChunkHandler);
    this._searchCompletedHandler = data => this.searchModel?.accept("completed", data);
    socket.on("search-completed", this._searchCompletedHandler);
    this._searchFailedHandler = data => this.searchModel?.accept("failed", data);
    socket.on("search-failed", this._searchFailedHandler);
    this._openTabHandler = ({ appId, windowInstanceId, filePath }) => {
      const myWindowId = new URLSearchParams(window.location.search).get("windowInstanceId");
      if (appId === "org.appmage.Files" && (windowInstanceId === myWindowId || !windowInstanceId)) {
        if (filePath) {
          const existing = this._tabs.find(t => t.path === filePath);
          if (existing) {
            this.activeTabId = existing.id;
            this.updateWorkspace();
            this.updateTabs();
          } else {
            this.newTab(filePath);
          }
        }
      }
    };
    socket.on("app:open-tab", this._openTabHandler);
  }
  registerHotkeys() {
    this.registerHotkey("toggle-hidden", { key: "h", ctrlKey: true }, this.t("Toggle Hidden Files"), () => this.run("files.hidden.set", { show: !this.showHidden }));
    this.registerHotkey("refresh", { key: "r", ctrlKey: true }, this.t("Refresh List"), () => this.run("files.refresh"));
    this.registerHotkey("go-parent", { key: "Backspace" }, this.t("Go to parent directory"), () => this.navigateUp());
    this.registerHotkey("toggle-preview", { key: "p", ctrlKey: true }, this.t("Toggle Preview Panel"), () => this.run("files.panels.set", { preview: !this.previewExpanded }));
    this.registerHotkey("search-focus", { key: "f", ctrlKey: true }, this.t("Focus Search"), () => this.searchInput.focus());
    this.registerHotkey("copy", { key: "c", ctrlKey: true }, this.t("Copy Selection"), () => {
      if (this.browser) this.browser.setClipboard("copy");
    });
    this.registerHotkey("cut", { key: "x", ctrlKey: true }, this.t("Cut Selection"), () => {
      const readOnly = Boolean(this.currentTab.readOnly);
      if (!readOnly && this.browser) this.browser.setClipboard("cut");
    });
    this.registerHotkey("paste", { key: "v", ctrlKey: true }, this.t("Paste Clipboard"), () => {
      const readOnly = Boolean(this.currentTab.readOnly);
      if (!readOnly && this.browser) this.browser.pasteClipboard();
    });
    this.registerHotkey("undo", { key: "z", ctrlKey: true }, this.t("Undo"), () => void this.browser?.undoLast());
    this.registerHotkey("delete", { key: "Delete" }, this.t("Move to Trash"), () => {
      const readOnly = Boolean(this.currentTab.readOnly);
      if (!readOnly && this.browser) this.browser.trashSelected();
    });
    this.registerHotkey("delete-perm", { key: "Delete", shiftKey: true }, this.t("Delete Permanently"), () => {
      const readOnly = Boolean(this.currentTab.readOnly);
      if (!readOnly && this.browser) this.browser.deleteSelected();
    });
    this.registerHotkey("rename", { key: "F2" }, this.t("Rename Selection"), () => {
      const readOnly = Boolean(this.currentTab.readOnly);
      if (!readOnly && this.browser && this.browser.focusedIndex !== -1) {
        this.browser.renameSelected(this.browser.items[this.browser.focusedIndex]);
      }
    });
    this.registerHotkey("select-all", { key: "a", ctrlKey: true }, this.t("Select All"), () => {
      if (this.browser) this.run("files.selection.set", { all: true });
    });
  }
  // --- Path Navigation ---
  /**
   * The user-facing navigation entry (breadcrumbs, sidebar, double-click, address bar): it runs the verified `files.navigate`
   * command. History steps call navigateDirect, which is also what the command executes.
   */
  navigateTo(targetPath, skipHistory = false) {
    if (skipHistory) return this.navigateDirect(targetPath, true);
    const normalized = typeof targetPath === "string" && targetPath.startsWith("/") ? path.normalize(targetPath) : targetPath;
    return this.execute("files.navigate", { path: normalized }).catch(async error => {
      this.log.warn("A folder did not open", { code: error.code, message: error.message });
      this.lastCommandError = error;
      // Another folder was chosen meanwhile, or the window closed: nothing to tell.
      if (error.code === "TARGET_NOT_FOUND" && !this.destroyed) await this.browser?.reportNotOpened(normalized, { code: this.rejectedNavigation?.code });
      return null;
    });
  }
  /**
   * Navigate this tab to targetPath. The path and the history entry are committed only after the listing for that exact
   * tab/load succeeded: a failed or missing folder leaves the last good folder, its history and its watcher
   * in place. `historyIndex` is the index a history step commits once its listing succeeds.
   */
  async navigateDirect(targetPath, skipHistory = false, { historyIndex = null } = {}) {
    const tab = this.currentTab;
    const previousPath = tab?.path ?? this.currentPath;
    this.currentPath = targetPath; // the listing target; not yet a committed history entry
    const loadState = await this.updateWorkspace();
    if (loadState?.phase !== "ready") {
      // failed: put the tab back on the last good folder (never another tab) and show its content again
      if (loadState?.phase === "failed" && tab && tab.path === targetPath && String(this.activeTabId) === loadState.tabId) {
        tab.path = previousPath;
        this.updateTabs();
        this.backBtn.disabled = this.historyIndex <= 0;
        this.forwardBtn.disabled = this.historyIndex >= this.history.length - 1;
        await this.updateWorkspace().catch(() => {});
        this.rejectedNavigation = { path: targetPath, at: Date.now(), code: loadState.errorCode };
      }
      return loadState;
    }
    // committed: swap the watcher, record history, then reset selection and search
    if (previousPath !== targetPath) this.rpc("FileManagerRpc.unwatchDirectory", { directoryPath: previousPath }).catch(() => {});
    try { localStorage.setItem("appmage.files.lastPath", targetPath); } catch { /* storage unavailable */ }
    this.rpc("FileManagerRpc.watchDirectory", { directoryPath: targetPath }).catch(() => {});
    if (historyIndex !== null) {
      this.historyIndex = historyIndex;
    } else if (!skipHistory) {
      this.history = this.history.slice(0, this.historyIndex + 1);
      this.history.push(targetPath);
      this.historyIndex = this.history.length - 1;
    }
    this.backBtn.disabled = this.historyIndex <= 0;
    this.forwardBtn.disabled = this.historyIndex >= this.history.length - 1;
    this.handleSelectionChanged([]);
    if (this.searchInput.value) {
      this.searchInput.value = "";
      this.handleSearchInput("");
    }
    this.updateTabs();
    this.refreshMenu();
    this.saveLayoutConfig();
    // The embedded terminal never follows folder changes: typing a `cd` into a live pty would land in whatever
    // foreground program owns it. The drawer reports followsFolder:false instead.
    return loadState;
  }
  /** Nothing is above "/": the Up button is off there and Backspace does nothing. */
  get atTop() { return this.currentPath === "/" || this.currentPath === ""; }
  navigateUp() {
    if (this.atTop) return;
    this.run("files.history.go", { direction: "up" });
  }
  navigateHistory(direction) {
    const next = this.historyIndex + (direction < 0 ? -1 : 1);
    if (next < 0 || next >= this.history.length) return;
    this.run("files.history.go", { direction: direction < 0 ? "back" : "forward" });
  }
  /** The free space shown is the one of the disk the open folder is on: measured again with every listing and after every file task. */
  async refreshSpace() {
    const directoryPath = this.currentPath;
    let space = null;
    try { space = await this.rpc("FileManagerRpc.getFreeSpace", { directoryPath }); } catch { /* unknown: nothing is shown */ }
    if (this.currentPath !== directoryPath || !this.statusBar) return;
    this.space = space;
    this.statusBar.setSpace?.(space);
  }
  async refreshWorkspace() {
    await this.updateWorkspace({ refreshCloudDrive: true });
  }
  async updateWorkspace({ refreshCloudDrive = false } = {}) {
    if (this.searchModel?.current) await this.searchModel.retire();
    this.searchQuery = "";
    if (this.searchInput) this.searchInput.value = "";
    this.statusBar?.setSearchLoading?.(false);
    this.statusBar?.setSearchError?.(null);
    const tabId = String(this.activeTabId);
    const directoryPath = this.currentPath;
    const loadId = ++this._workspaceLoadId;
    this.workspaceLoadState = { tabId, directoryPath, loadId, phase: "loading", entryCount: null };
    const isCurrent = () => this._workspaceLoadId === loadId && String(this.activeTabId) === tabId && this.currentPath === directoryPath;
    this.breadcrumbs.setPath(directoryPath);
    if (this.upBtn) this.upBtn.disabled = this.atTop;
    this.sidebar.setActivePath(directoryPath);
    // Snapshot the saved selection for this tab *before* setItems clears it
    const savedSelection = this.currentTab?.selectedItems ? [...this.currentTab.selectedItems] : [];
    // Fetch directory contents
    try {
      const result = await this.rpc("FileManagerRpc.listDirectory", {
        directoryPath,
        showHidden: this.showHidden,
        refreshCloudDrive
      });
      if (!isCurrent()) return { tabId, directoryPath, loadId, phase: "stale", entryCount: null };
      if (!Array.isArray(result?.files)) throw new Error("Directory listing returned no file array");
      this.browser.setItems(result.files);
      // Restore per-tab selection after items are loaded (tab switch or folder reload)
      if (savedSelection.length > 0) {
        this.browser.restoreSelection(savedSelection);
      } else {
        this.handleSelectionChanged([]);
      }
      this.statusBar.setStats(result.files, this.selectedItems);
      void this.refreshSpace();
      this.workspaceLoadState = { tabId, directoryPath, loadId, phase: "ready", entryCount: result.files.length };
      return this.workspaceLoadState;
    } catch (err) {
      if (!isCurrent()) return { tabId, directoryPath, loadId, phase: "stale", entryCount: null };
      this.log.warn("A folder could not be listed", { code: err?.code, message: err?.message });
      this.browser.renderError(this.t("The folder could not be opened."));
      this.handleSelectionChanged([]);
      this.workspaceLoadState = { tabId, directoryPath, loadId, phase: "failed", entryCount: null, errorCode: err.code || null };
      return this.workspaceLoadState;
    }
  }
  // --- Tab Management ---
  newTab(startPath = "~") {
    const tab = {
      id: `tab-${crypto.randomUUID()}`,
      path: startPath,
      history: [startPath],
      historyIndex: 0,
      selectedItems: [],
      customTitle: null
    };
    this._tabs.push(tab);
    this.activeTabId = tab.id;
    // Watch path
    this.rpc("FileManagerRpc.watchDirectory", { directoryPath: startPath }).catch(() => {});
    this.updateWorkspace();
    this.updateTabs();
    this.refreshMenu();
    this.saveLayoutConfig();
  }
  // Menu, hotkey, tab-strip button and context menu all close tabs through the verified command.
  closeTab(tabId) { return this.run("files.tab.close", { tabId: String(tabId) }); }
  onTabClosed(tabId) {
    if (this._tabs.length <= 1) return;
    const idx = this._tabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;
    const closedTab = this._tabs[idx];
    this.rpc("FileManagerRpc.unwatchDirectory", { directoryPath: closedTab.path }).catch(() => {});
    this._tabs.splice(idx, 1);
    if (this.activeTabId === tabId) {
      const nextActiveIdx = Math.min(idx, this._tabs.length - 1);
      this.activeTabId = this._tabs[nextActiveIdx].id;
    }
    this.updateWorkspace();
    this.updateTabs();
    this.refreshMenu();
    this.saveLayoutConfig();
  }
  onTabSelected(tabId) {
    // NOTE: OsAppShellBase.selectTab already guards against duplicate calls.
    // Do NOT add an early-return guard here — this.activeTabId was already updated
    // by the base class before this callback fires.
    this.activeTabId = tabId;
    this.updateWorkspace();
    this.updateTabs();
    this.refreshMenu();
    this.saveLayoutConfig();
  }
  /** The name of the place (Home, a Cloud Drive) whose root this path is, if any. */
  placeName(target) {
    const want = String(target || "").replace(/\/+$/, "");
    return this.sidebar?.placeRoots?.().find(root => root.path.replace(/\/+$/, "") === want)?.label || null;
  }
  updateTabs() {
    const displayTabs = this._tabs.map(tab => {
      let name = tab.customTitle;
      if (!name) {
        name = path.basename(tab.path);
        if (tab.path === "/") {
          name = this.t("Root");
        } else if (tab.path && /^\/home\/[^/]+\/?$/.test(tab.path)) {
          // Any /home/<user> path shows as "Home"
          name = this.t("Home");
        } else if (this.placeName(tab.path)) {
          // A Cloud Drive's root shows the drive's name, not its id (2026-12-09).
          name = this.placeName(tab.path);
        } else if (!name && tab.path) {
          name = tab.path;
        } else if (!name) {
          name = this.t("Files");
        }
      }
      return {
        id: tab.id,
        title: name,
        icon: tab.path && tab.path === this.sidebar?.trashPath ? "trash" : "folder-fill"
      };
    });
    this.setTabs(displayTabs, this.activeTabId);
  }
  async onTabRenameRequested(tabId, currentTitle) {
    const tab = this._tabs.find(t => t.id === tabId);
    if (!tab) return;
    const newTitle = await this.promptDialog(this.t("Rename Tab:"), { title:this.t("Rename Tab"), defaultValue:currentTitle });
    if (newTitle !== null) {
      const trimmed = newTitle.trim();
      tab.customTitle = trimmed || null;
      this.updateTabs();
      this.saveLayoutConfig();
    }
  }
  updatePreviewAndProperties() {
    const isSingleSelection = this.selectedItems.length === 1;
    if (isSingleSelection) {
      const item = this.selectedItems[0];
      this.previewPanel.previewFile(item);
      if (this.propertiesPanel) {
        this.propertiesPanel.showProperties(item);
      }
    } else {
      this.previewPanel.clearPreview();
      if (this.propertiesPanel) {
        this.propertiesPanel.clearProperties();
      }
    }
  }
  handleSelectionChanged(items) {
    // Check if the selection has actually changed
    const currentPaths = (this.selectedItems || []).map(i => i.path).join(",");
    const newPaths = (items || []).map(i => i.path).join(",");
    if (currentPaths === newPaths) {
      return;
    }
    this.selectedItems = items;
    this.statusBar.setStats(ownItems(this.browser.items), this.selectedItems);
    this.updatePreviewAndProperties();
    this.saveLayoutConfig();
  }
  // --- Toggle Panes & Layouts ---
  toggleHiddenFiles() {
    this.showHidden = !this.showHidden;
    this.updateToolbarButtons();
    this.refreshWorkspace();
    this.saveLayoutConfig();
  }
  togglePreviewPanel() {
    this.previewExpanded = !this.previewExpanded;
    this.applyColumns();
    this.updateToolbarButtons();
    this.saveLayoutConfig();
  }
  toggleSidebar() {
    this.sidebarExpanded = !this.sidebarExpanded;
    this.applyColumns();
    this.saveLayoutConfig();
  }
  toggleWidePreview() {
    this.previewWide = !this.previewWide;
    this.applyColumns();
    this.saveLayoutConfig();
  }
  /**
   * Open or close the embedded terminal drawer. Calls are serialised so a repeated toggle never mounts two panels, a
   * panel whose creation finishes after the window was destroyed is destroyed at once with its shell, and a failed creation
   * leaves the drawer closed with no panel. `forceOpen` undefined toggles (status bar link and view menu).
   */
  toggleTerminal(forceOpen) {
    const run = (this._drawerChain || Promise.resolve()).catch(() => {}).then(() => this._setTerminalOpen(forceOpen));
    this._drawerChain = run.catch(() => {});
    return run;
  }
  async _setTerminalOpen(forceOpen) {
    if (this.destroyed) throw Object.assign(new Error("The Files window is closed"), { code: "STALE_TARGET" });
    const open = forceOpen !== undefined ? forceOpen === true : !this.terminalExpanded;
    if (!open) {
      this.terminalExpanded = false;
      this.bottomDrawer.dataset.collapsed = "true";
      this.bottomDrawer.style.blockSize = "0px";
      this.saveLayoutConfig();
      this.model?.notify?.();
      return { open: false };
    }
    this.terminalExpanded = true;
    this.bottomDrawer.dataset.collapsed = "false";
    this.bottomDrawer.style.blockSize = `${this.terminalHeight}px`;
    if (!this.terminalPanel) {
      let panel = null;
      try {
        const dummyTabsContainer = this.el("div"); // Unattached element to hide terminal tabs
        // `embedded` keeps the panel to ONE shell of its own: it never lists, adopts or restores the Terminal app's sessions and
        // the shell is terminated when this window closes. `cwd` is the LAUNCH folder only; the shell never follows later
        // folder changes (followsFolder:false), because typing a cd into a live pty would land in whatever program owns it.
        panel = await this.createManagedComponent("terminal/TerminalPanel", this.terminalHost, {
          instanceId: `${this.config.instanceId}-embedded-term`,
          embedded: true,
          cwd: this.currentPath,
          tabsContainer: dummyTabsContainer,
          hideTitle: true
        });
      } catch (err) {
        this.log.error("Failed to construct embedded terminal panel:", err);
        this.terminalPanel = null;
        this.terminalExpanded = false;
        this.bottomDrawer.dataset.collapsed = "true";
        this.bottomDrawer.style.blockSize = "0px";
        this.model?.notify?.();
        throw Object.assign(new Error("The embedded terminal could not be started"), { code: "TERMINAL_UNAVAILABLE", cause: err });
      }
      if (this.destroyed) {
        // the window was closed while the panel was starting: its shell must not outlive it
        try { panel?.destroy?.(); } catch { /* best effort */ }
        throw Object.assign(new Error("The Files window was closed while the terminal started"), { code: "STALE_TARGET" });
      }
      this.terminalPanel = panel;
    }
    this.saveLayoutConfig();
    this.model?.notify?.();
    return { open: true };
  }
  toggleSearchFilterMenu(show) {
    if (!this.filterMenu) return;
    const visible = show !== undefined ? show : this.filterMenu.hidden;
    this.filterMenu.hidden = !visible;
    if (this.filterBtn) {
      this.filterBtn.setAttribute("data-active", String(visible));
    }
  }
  // --- Streaming Native Search ---
  handleSearchInput(query) {
    clearTimeout(this._searchInputTimer);
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return this.run("files.search.clear");
    }
    // Parse query and filters
    let extension = undefined;
    let searchContent = this.searchMode === "content";
    let finalQuery = trimmedQuery;
    // Parse ext:XYZ or extension:XYZ
    const extMatch = finalQuery.match(/(?:^|\s)(?:ext|extension):([a-zA-Z0-9]+)(?=\s|$)/i);
    if (extMatch) {
      extension = extMatch[1].toLowerCase();
      finalQuery = finalQuery.replace(extMatch[0], "").trim();
    }
    // Parse content:XYZ or text:XYZ
    const contentMatch = finalQuery.match(/(?:^|\s)(?:content|text):(.+)/i);
    if (contentMatch) {
      searchContent = true;
      finalQuery = contentMatch[1].trim();
    }
    return this.run("files.search.start", {
      query: finalQuery || ".",
      mode: searchContent ? "content" : "name",
      recursive: this.searchRecursive,
      ...(extension ? { extension } : {})
    });
  }
  refreshMenu() {
    const sortItem = (labelKey, by) => ({ type: "radio", labelKey, checked: this.browser?.sortBy === by, commandId: "files.sort.set", commandInput: () => ({ by, order: this.browser?.sortOrder === "desc" ? "desc" : "asc" }) });
    const viewItem = (labelKey, mode) => ({ type: "radio", labelKey, checked: this.viewMode === mode, commandId: "files.view.set", commandInput: { mode } });
    this.setMenuModel([
      { labelKey: "New Tab", icon: "plus-lg", hint: "Ctrl+T", commandId: "files.tab.new" },
      { labelKey: "Close Tab", icon: "x-lg", hint: "Ctrl+W", commandId: "files.tab.close", commandInput: () => ({ tabId: String(this.activeTabId) }) },
      { labelKey: "New Window", icon: "window-plus", action: () => this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", startupIntent: "new" }) },
      { labelKey: "Refresh", icon: "arrow-clockwise", hint: "Ctrl+R", commandId: "files.refresh" },
      { labelKey: "Show Hidden Files", icon: "eye", type: "checkbox", checked: this.showHidden, hint: "Ctrl+H", commandId: "files.hidden.set", commandInput: () => ({ show: !this.showHidden }) },
      { type: "separator" },
      { labelKey: { rename: "Undo Rename", move: "Undo Move", trash: "Undo Move to Trash" }[this.model?.undo.last?.kind] || "Undo", icon: "arrow-counterclockwise", hint: "Ctrl+Z", disabled: !this.model?.undo.last, action: () => this.browser?.undoLast() },
      { type: "separator" },
      {
        type: "submenu", labelKey: "Sort By", icon: "sort-alpha-down", children: [
          sortItem("Name", "name"), sortItem("Size", "size"), sortItem("Type", "type"), sortItem("Date Modified", "date"),
          { type: "separator" },
          { type: "checkbox", labelKey: "Reverse Order", checked: this.browser?.sortOrder === "desc", commandId: "files.sort.set", commandInput: () => ({ by: this.browser?.sortBy || "name", order: this.browser?.sortOrder === "asc" ? "desc" : "asc" }) }
        ]
      },
      { type: "separator" },
      { labelKey: "Sidebar", type: "checkbox", checked: this.sidebarExpanded, commandId: "files.panels.set", commandInput: () => ({ sidebar: !this.sidebarExpanded }) },
      { labelKey: "Preview Panel", type: "checkbox", checked: this.previewExpanded, hint: "Ctrl+P", commandId: "files.panels.set", commandInput: () => ({ preview: !this.previewExpanded }) },
      { labelKey: "Embedded Terminal", type: "checkbox", checked: this.terminalExpanded, commandId: "files.terminal.set-open", commandInput: () => ({ open: !this.terminalExpanded }) },
      { type: "separator" },
      {
        type: "submenu", labelKey: "View Mode", icon: "grid", children: [
          viewItem("Grid View", "grid"), viewItem("Icon View", "icon"), viewItem("Tree View", "tree")
        ]
      }
    ]);
  }

  setBrowserSort(field) {
    return this.browser ? this.run("files.sort.set", { by: field, order: this.browser.sortOrder === "desc" ? "desc" : "asc" }) : Promise.resolve(null);
  }
  toggleBrowserSortOrder() {
    return this.browser ? this.run("files.sort.set", { by: this.browser.sortBy || "name", order: this.browser.sortOrder === "asc" ? "desc" : "asc" }) : Promise.resolve(null);
  }
  setupCrashRecovery() {
    this._crashRecoveryWindow = window;
    this._stopFailureWatch = watchUnhandledFailures({ target: window, log: this.log, isReady: () => this._started === true, cover: message => this.showCrashScreen(message) });
  }
  /** Files did not start. What went wrong is in the log, not on the screen. */
  showCrashScreen() {
    if (document.getElementById("ofm-crash-screen")) return;
    const overlay = document.createElement("div");
    overlay.id = "ofm-crash-screen";
    overlay.style.cssText = `
      position: fixed;
      inset: 0;
      z-index: 10000;
      background: rgba(15, 15, 20, 0.85);
      backdrop-filter: blur(24px) saturate(140%);
      -webkit-backdrop-filter: blur(24px) saturate(140%);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px;
      color: #f1f5f9;
      font-family: var(--app-font-ui);
      text-align: center;
      animation: fadeIn var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    `;
    const card = document.createElement("div");
    card.style.cssText = `
      max-width: 480px;
      width: 100%;
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      border-radius: var(--os-radius-md);
      padding: 32px 24px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 16px;
      box-shadow: 0 20px 40px color-mix(in srgb, var(--os-shadow-color) 50%, transparent);
    `;
    const icon = document.createElement("i");
    icon.className = "bi bi-exclamation-octagon-fill";
    icon.style.cssText = `
      font-size: 4rem;
      color: var(--fm-primary, #3b82f6);
    `;
    const title = document.createElement("h2");
    title.textContent = this.t("Application Unresponsive");
    title.style.cssText = `
      margin: 0;
      font-size: var(--os-text-xl, 1.5rem);
      font-weight: 600;
    `;
    const desc = document.createElement("p");
    desc.textContent = this.t("The application encountered a problem and has stopped responding. You can try reloading the application to recover.");
    desc.style.cssText = `
      margin: 0;
      font-size: var(--os-text-sm, 0.875rem);
      color: #94a3b8; /* on the fixed dark reload overlay in either mode */
      line-height: 1.5;
    `;
    const reloadBtn = document.createElement("button");
    reloadBtn.textContent = this.t("Reload Application");
    reloadBtn.style.cssText = `
      background: var(--fm-primary, #3b82f6);
      color: var(--os-on-color);
      border: 0;
      border-radius: var(--os-radius-sm);
      padding: 10px 20px;
      font-size: var(--os-text-sm, 0.875rem);
      font-weight: 600;
      cursor: pointer;
      transition: background var(--os-motion-duration-base);
    `;
    reloadBtn.onmouseover = () => { reloadBtn.style.background = "#2563eb"; };
    reloadBtn.onmouseout = () => { reloadBtn.style.background = "var(--fm-primary, #3b82f6)"; };
    reloadBtn.onclick = () => {
      location.reload();
    };
    card.append(icon, title, desc, reloadBtn);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }
  destroy() {
    this.destroyed = true;
    clearTimeout(this._lateRefresh);
    this._columnsObserver?.disconnect();
    this._columnsObserver = null;
    this._stopFailureWatch?.();
    this._stopFailureWatch = null;
    this._crashRecoveryWindow?.removeEventListener("pointerdown", this._onWindowPointerDownForSearchFilter);
    this._crashRecoveryWindow = null;
    this._onWindowPointerDownForSearchFilter = null;
    clearTimeout(this._searchInputTimer);
    this.model?.dispose();
    this.rpc("FileManagerRpc.unwatchDirectory", { directoryPath: this.currentPath }).catch(() => {});
    const socket = this.appClient?.rpcClient?.socket;
    if (socket) {
      if (this._directoryChangedHandler) socket.off("directory-changed", this._directoryChangedHandler);
      if (this._searchResultChunkHandler) socket.off("search-result-chunk", this._searchResultChunkHandler);
      if (this._searchCompletedHandler) socket.off("search-completed", this._searchCompletedHandler);
      if (this._searchFailedHandler) socket.off("search-failed", this._searchFailedHandler);
      if (this._openTabHandler) socket.off("app:open-tab", this._openTabHandler);
    }
    this.breadcrumbs?.destroy();
    this.sidebar?.destroy();
    this.browser?.destroy();
    this.previewPanel?.destroy();
    this.propertiesPanel?.destroy();
    this.statusBar?.destroy();
    this.fileTasks?.stop();
    this.terminalPanel?.destroy();
    super.destroy();
  }
}
