import { spawn } from "node:child_process";
import { access, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { confinedTool } from "./confined-tool.js";
import { FolderTree, OpenPlaces } from "./open-places.js";
import { linkedPlaces, searchExclusions } from "../ai/permissions/ProtectedPlaces.js";
import { Logger, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";

const log = Logger.getLogger("os-core", "FileSearch");
const owners = new WeakMap();
const MAX_RESULTS = 500;
const MAX_RESULT_BYTES = 512 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const validId = id => typeof id === "string" && /^search-[a-zA-Z0-9-]{1,100}$/u.test(id);
const fail = (code, message) => Object.assign(new Error(message), { code });
const utf8 = bytes => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const jsonText = value => typeof value?.text === "string" ? value.text : typeof value?.bytes === "string" ? utf8(Buffer.from(value.bytes, "base64")) : null;

/** Per authenticated connection; RPC instances/facades are deliberately not used as ownership. */
export function fileSearchSession(appServer, socket) {
  if (!socket?.id || typeof socket.emit !== "function") throw fail("SEARCH_TRANSPORT_REQUIRED", "Search requires a live event connection");
  let sessions = owners.get(appServer);
  if (!sessions) owners.set(appServer, sessions = new Map());
  let session = sessions.get(socket.id);
  if (!session) {
    session = new FileSearchSession(socket);
    sessions.set(socket.id, session);
    socket.on("disconnect", () => { session.dispose(); sessions.delete(socket.id); });
  }
  return session;
}

/** What was typed is text. In a name search with a "*", "*" stands for any characters and "?" for one, over the whole name. */
export function namePattern(query) {
  if (!query.includes("*")) return ["--fixed-strings", query];
  const regex = query.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*+/gu, ".*").replace(/\?/gu, ".");
  return ["--regex", `^${regex}$`];
}

export function searchArguments({ query, directoryPath, searchContent, recursive = true, filters = {}, byPerson = false, realDirectory = directoryPath }, homeDir = os.homedir(), linked = []) {
  if (typeof query !== "string" || !query || query.length > 512 || query.includes("\0") || !path.isAbsolute(directoryPath) || directoryPath.includes("\0")) throw fail("INVALID_SEARCH_INPUT", "Use a nonempty bounded query and an absolute folder");
  const extension = filters.extension;
  if (extension !== undefined && !/^[a-zA-Z0-9]{1,24}$/u.test(extension)) throw fail("INVALID_SEARCH_INPUT", "Extension must contain 1–24 letters or digits");
  const bin = searchContent ? "rg" : "fd";
  const args = searchContent
    ? ["--json", "--no-config", "--hidden", "--glob", "!.git"]
    : ["--print0", "--color", "never", "--hidden", "--exclude", ".git", "--ignore-case", "--show-errors"];
  if (!recursive) args.push("--max-depth", "1");
  if (extension) args.push(searchContent ? "--glob" : "--extension", searchContent ? `*.${extension}` : extension);
  // Protected places are not searched. rg reads a glob from the folder it runs in, fd from the folder it searches.
  for (const place of searchExclusions(realDirectory, homeDir, process.env, { linked, byPerson })) args.push(...(searchContent ? ["--glob", `!${place}`] : ["--exclude", place]));
  const [mode, pattern] = searchContent ? ["--fixed-strings", query] : namePattern(query);
  args.push(mode, "--", pattern, directoryPath);
  return { bin, args, cwd: directoryPath };
}

export class FileSearchSession {
  constructor(socket, { spawnChild = spawn, deadlineMs = 30_000, retainMs = 0, logger = log } = {}) {
    this.log = logger;
    this.socket = socket;
    this.spawnChild = spawnChild;
    this.deadlineMs = deadlineMs;
    this.retainMs = retainMs;
    this.records = new Map();
    this.closed = false;
  }

  async start(input) {
    if (this.closed) throw fail("STALE_TARGET", "Search connection was closed");
    if (!validId(input.searchId)) throw fail("INVALID_SEARCH_INPUT", "An exact search ID is required");
    if (this.records.has(input.searchId)) throw fail("SEARCH_ID_CONFLICT", "Search IDs cannot be reused");
    searchArguments(input); // refuses bad input before anything is opened
    const places = new OpenPlaces(); // the folder stays open until the search has ended
    let folder;
    try {
      folder = await places.folder(input.directoryPath).catch(error => { throw error.code === "ENOTDIR" ? fail("SEARCH_DIRECTORY_INVALID", "Search target is not a folder") : error; });
      await access(`${folder.at}/.`, constants.R_OK | constants.X_OK);
      const { bin, args } = searchArguments({ ...input, realDirectory: folder.real }, os.homedir(), await linkedPlaces(os.homedir()));
      return await this.admit(input, { bin, args, places, at: folder.at });
    } catch (error) { await places.close(); throw error; }
  }

  async admit(input, { bin, args, places, at }) {
    // Check again after asynchronous admission. Two RPC requests can race.
    if (this.closed) throw fail("STALE_TARGET", "Search connection was closed");
    if (this.records.has(input.searchId)) throw fail("SEARCH_ID_CONFLICT", "Search IDs cannot be reused");
    if ([...this.records.values()].filter(record => record.phase === "running").length >= 2) throw fail("SEARCH_BUSY", "At most two searches may run on one connection");
    while (this.records.size >= 4) {
      const old = [...this.records.values()].find(record => record.phase !== "running");
      if (!old) throw fail("SEARCH_BUSY", "Search capacity is full");
      clearTimeout(old.expiry);
      this.records.delete(old.searchId);
    }
    const record = { searchId: input.searchId, directoryPath: input.directoryPath, phase: "running", mode: bin === "rg" ? "text" : "name", began: Date.now(), results: [], pending: [], batchTimer: null, bytes: 0, truncated: false, errorCode: null, child: null, deadline: null, expiry: null, places, lstat: null };
    const tree = new FolderTree(`${at}/.`);
    // The folders are closed only when the look at a result that is still going on has ended: it uses them.
    let looking = null;
    record.lstat = relative => (looking = (async () => lstat(await tree.at(relative || "")))());
    record.close = async () => { await looking?.catch(() => {}); await tree.close(); await places.close(); };
    this.records.set(record.searchId, record);
    record.deadline = setTimeout(() => this.finish(record, "failed", "SEARCH_TIMEOUT"), this.deadlineMs);
    record.deadline.unref?.();
    void this.run(record, bin, args, at).catch(error => this.finish(record, "failed", error.code === "ENOENT" ? "NATIVE_SEARCH_UNAVAILABLE" : error.code || "SEARCH_FAILED"));
    return this.status(record.searchId);
  }

  emit(topic, data) {
    if (this.closed) return;
    // events: search-result-chunk, search-completed, search-failed
    try { if (this.socket.emit(topic, data) === false) this.dispose(); } catch { this.dispose(); }
  }

  flush(record) {
    clearTimeout(record.batchTimer); record.batchTimer = null;
    if (!record.pending.length) return;
    const matches = record.pending;
    record.pending = [];
    this.emit("search-result-chunk", { searchId: record.searchId, matches });
  }

  /** `facts`: how the search program ended. The log names neither the folder nor what was searched for. */
  finish(record, phase, errorCode = null, facts = {}) {
    if (record.phase !== "running") return;
    this.flush(record);
    record.phase = phase;
    record.errorCode = errorCode;
    if (phase === "failed") this.log.warn("A search for files did not work", { code: errorCode, mode: record.mode, found: record.results.length, ms: Date.now() - record.began, ...facts });
    clearTimeout(record.deadline);
    // Owned child handle, never a bare PID. No process can be silently retargeted.
    if (record.child && record.child.exitCode === null && record.child.signalCode === null) {
      try { record.child.kill("SIGKILL"); } catch { /* phase still records failure/cancellation */ }
    }
    if (this.retainMs > 0) {
      record.expiry = setTimeout(() => { if (this.records.get(record.searchId) === record) this.records.delete(record.searchId); }, this.retainMs);
      record.expiry.unref?.();
    }
    record.close().catch(() => {});
    const status = this.status(record.searchId);
    this.emit(phase === "failed" ? "search-failed" : "search-completed", { ...status, error: errorCode });
  }

  async add(record, row) {
    if (record.phase !== "running") return;
    if (typeof row.path === "string") row.path = path.resolve(record.directoryPath, row.path);
    if (typeof row.path !== "string" || row.path.includes("\0") || Buffer.byteLength(row.path) > 4096 || !path.isAbsolute(row.path)) throw fail("INVALID_SEARCH_OUTPUT", "Search returned an invalid path");
    const relative = path.relative(record.directoryPath, row.path);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw fail("INVALID_SEARCH_OUTPUT", "Search result escaped its folder");
    row.name = path.basename(row.path);
    if (row.isDir === undefined) {
      // fd's NUL output contains no type information; do not label folders files.
      let metadata;
      try { metadata = await record.lstat(relative); } catch (error) { throw fail(error.code || "SEARCH_RESULT_CHANGED", "A result changed while being read"); }
      row.isDir = metadata.isDirectory();
      row.isSymlink = metadata.isSymbolicLink();
      row.size = metadata.size;
      row.mtime = metadata.mtimeMs;
    }
    if (record.phase !== "running") return;
    const bytes = Buffer.byteLength(JSON.stringify(row));
    if (record.results.length >= MAX_RESULTS || record.bytes + bytes > MAX_RESULT_BYTES) {
      record.truncated = true;
      this.finish(record, "completed");
      return;
    }
    record.results.push(row);
    record.bytes += bytes;
    // Bounded batches keep even maximal UTF-8 paths under the event budget.
    record.pending.push(row);
    if (record.pending.length === 8) this.flush(record);
    else if (!record.batchTimer) {
      record.batchTimer = setTimeout(() => this.flush(record), 80);
      record.batchTimer.unref?.();
    }
  }

  async consume(record, bin, bytes) {
    if (!bytes.length || record.phase !== "running") return;
    if (bin === "fd") return this.add(record, { path: utf8(bytes) });
    const event = JSON.parse(utf8(bytes));
    if (event.type !== "match") return;
    const data = event.data;
    const filePath = jsonText(data?.path);
    const line = data?.line_number;
    const column = (data?.submatches?.[0]?.start ?? 0) + 1;
    if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) throw fail("INVALID_SEARCH_OUTPUT", "Search returned invalid match coordinates");
    const content = (jsonText(data.lines) || "").replace(/[\r\n]+$/u, "").slice(0, 256);
    await this.add(record, { path: filePath, isDir: false, line, column, content });
  }

  async run(record, bin, args, at) {
    // It runs in the open folder and names everything from there. (The folder's own name may lead elsewhere by now.)
    const tool = confinedTool(bin, [...args.slice(0, -1), "."], { read: [at], cwd: at });
    const child = this.spawnChild(tool.command, tool.args, { stdio: ["ignore", "pipe", "pipe", ...tool.stdio], shell: false,
      env: childEnvironment({ LD_LIBRARY_PATH: "/usr/lib/appmage/file-search/lib" }) });
    record.child = child;
    let stderr = "";
    child.stderr.on("data", bytes => { stderr = (stderr + bytes.toString()).slice(0, 4096); });
    const closed = new Promise(resolve => {
      child.once("error", error => { this.finish(record, "failed", error.code === "ENOENT" ? "NATIVE_SEARCH_UNAVAILABLE" : "SEARCH_FAILED", { notStarted: error.code || "unknown" }); resolve({ code: null, signal: null }); });
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    let pending = Buffer.alloc(0);
    const separator = bin === "fd" ? 0 : 10;
    for await (const chunk of child.stdout) {
      if (record.phase !== "running") break;
      pending = Buffer.concat([pending, chunk]);
      let end;
      while ((end = pending.indexOf(separator)) !== -1) {
        const item = pending.subarray(0, end);
        pending = pending.subarray(end + 1);
        if (item.length > MAX_RECORD_BYTES) throw fail("SEARCH_RECORD_TOO_LARGE", "Search record exceeded the budget");
        await this.consume(record, bin, item);
        if (record.phase !== "running") break;
      }
      if (pending.length > MAX_RECORD_BYTES) throw fail("SEARCH_RECORD_TOO_LARGE", "Search record exceeded the budget");
    }
    if (record.phase !== "running") return;
    if (pending.length) {
      if (bin === "fd") throw fail("INVALID_SEARCH_OUTPUT", "Unterminated filename record");
      await this.consume(record, bin, pending);
    }
    const { code, signal } = await closed;
    if (record.phase !== "running") return;
    if (code === 127) return this.finish(record, "failed", "NATIVE_SEARCH_UNAVAILABLE"); // there is no such program
    if (signal || stderr || (code !== 0 && !(bin === "rg" && code === 1))) this.finish(record, "failed", "SEARCH_PROCESS_FAILED", { exitCode: code, signal, complained: Boolean(stderr) });
    else this.finish(record, "completed");
  }

  status(searchId, { offset = 0, limit = 0, includeContent = false } = {}) {
    if (!Number.isInteger(offset) || offset < 0 || offset > 500 || !Number.isInteger(limit) || limit < 0 || limit > 10 || typeof includeContent !== "boolean") throw fail("INVALID_SEARCH_INPUT", "Invalid bounded result page");
    const record = this.records.get(searchId);
    if (!record) throw fail("TARGET_NOT_FOUND", "No owned search with that ID");
    const rows = record.results.slice(offset, offset + limit).map(({ content, ...row }) => includeContent ? { ...row, content } : row);
    return { searchId, directoryPath: record.directoryPath, phase: record.phase, count: record.results.length, truncated: record.truncated, errorCode: record.errorCode, offset, returned: rows.length, rows };
  }

  /** For whoever asks what was found: a search that did not work is an error, never "nothing found". What it found before it failed is given, with its phase. */
  read(searchId, options) {
    const answer = this.status(searchId, options);
    if (answer.phase === "failed" && !answer.count) throw fail("SEARCH_FAILED", `The search did not work (${answer.errorCode}). It is not known whether anything matches. Try again.`);
    return answer;
  }

  cancel(searchId) {
    const record = this.records.get(searchId);
    if (!record) throw fail("TARGET_NOT_FOUND", "No owned search with that ID");
    this.finish(record, "cancelled");
    return this.status(searchId);
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const record of this.records.values()) { this.finish(record, "cancelled"); clearTimeout(record.expiry); }
    this.records.clear();
  }
}
