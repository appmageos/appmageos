import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { readPicture, writeImagePdf } from "./image-pdf.js";
import { makeThumbnail } from "./theme-thumbnails.js";
import { fsyncDir } from "../../../../user-session-server/src/runtime-kit/AtomicPersistence.js";
import { userCacheHome } from "./user-data-paths.js";
import { isFeeder, parseScanOptions, scanArguments } from "./scan-options.js";

/** Asking a network scanner takes seconds. The app's commands may take 30 s, so this answers before that. */
const ASK_MS = 27_000;
/** A scan ends when the scanner has sent nothing for this long; a fine scan is sent in one late piece by some. */
const SILENT_MS = 3 * 60_000, SILENT_FINE_MS = 10 * 60_000, FINE_DPI = 600;
const MAX_PAGES = 500, SECOND_SIGNAL_MS = 10_000, KILL_MS = 15_000;
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"]);
const PARTIAL = /^\.scan-[0-9a-f-]{36}\.partial$/u;
const failure = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });

/** The scanning tool's own words (sane_strstatus) and what they mean here. */
const TROUBLE = [
  [/feeder out of documents/iu, "SCAN_FEEDER_EMPTY"], [/feeder jammed/iu, "SCAN_FEEDER_JAMMED"], [/cover is open/iu, "SCANNER_COVER_OPEN"],
  [/device busy/iu, "SCANNER_BUSY"], [/access to resource has been denied/iu, "SCANNER_NOT_ALLOWED"], [/no space left|disk quota/iu, "SCAN_DISK_FULL"],
  [/open of device .* failed|error during device I\/O|no SANE devices found/iu, "SCANNER_UNREACHABLE"]
];
export const scanTrouble = words => TROUBLE.find(([pattern]) => pattern.test(words))?.[1] || "SCAN_FAILED";
const notSaved = error => failure(["ENOSPC", "EDQUOT"].includes(error.code) ? "SCAN_DISK_FULL" : "SCAN_NOT_SAVED", "The scan could not be saved", error);

/**
 * One scanner job at a time for this person, and the document it makes. Every scanned page is saved at once: a PDF is
 * written again with the page added, so nothing waits to be saved. The pages of the PDF at hand are kept in the cache
 * until the next document is begun, or until the session ends (clearScanLeftovers). Pages that couldn't be saved stay
 * there too, for another try.
 */
export class ScanDesk {
  constructor({ folder, tasks = null, log = null, run = execFile, start = spawn, thumbnail = makeThumbnail, cache = path.join(userCacheHome(process.env), "appmage", "scans"), silentMs = null }) {
    Object.assign(this, { folder, tasks, log, run, start, thumbnail, cache, silentMs });
    this.scan = null;
    this.document = null;
    this.unsaved = null;
    this.opening = null;
    this.options = new Map();
  }

  ask(args) {
    return new Promise((resolve, reject) => { this.asked = this.run("scanimage", args, { env: childEnvironment({ LC_ALL: "C.UTF-8", LANGUAGE: "C" }), timeout: ASK_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(String(stdout));
      if (error.killed || error.signal) return reject(failure("SCANNER_SILENT", "The scanner took too long to answer", error));
      const code = scanTrouble(String(stderr));
      reject(failure(code === "SCAN_FAILED" ? "SCANNERS_UNREADABLE" : code, "The scanner could not be asked", error));
    }); });
  }

  async scanners() {
    const output = await this.ask(["-f", "%d|%v|%m|%t%n"]);
    return output.split("\n").map(line => line.split("|")).filter(([device, , , type]) => device && type !== undefined && !device.startsWith("v4l:"))
      .map(([device, vendor, model, type]) => ({ device, vendor, model, type }));
  }

  /** What this scanner can do; asked once, as the scanner must be opened for it. */
  async scannerOptions(device) {
    if (!this.options.has(device)) this.options.set(device, parseScanOptions(await this.ask([`--device-name=${device}`, "--all-options"])));
    const { modes, sources, resolutions, area } = this.options.get(device);
    return { modes: Object.keys(modes), resolutions, sources: sources.map(name => ({ name, feeder: isFeeder(name), bothSides: /duplex/iu.test(name) })), pageSizes: Boolean(area) };
  }

  state() {
    const { scan, document, unsaved } = this;
    return {
      ...(unsaved ? { unsavedPages: unsaved.pages.length } : {}),
      scan: scan && { id: scan.id, status: scan.status, page: scan.page, progress: scan.progress, pagesAdded: scan.pagesAdded, ...(scan.code ? { code: scan.code } : {}) },
      document: document && { id: document.id, kind: document.kind, path: document.path, fileBytes: document.fileBytes, pages: document.pages.map(({ id, path: file }) => ({ id, ...(file ? { path: file } : {}) })) }
    };
  }

  /** Starts a scan and answers with the state at once; `finished()` waits for its end. */
  async open(request) {
    this.refuseWhileBusy();
    const opening = this.opening = {};
    const cancelled = new Promise(resolve => { opening.cancel = () => { opening.cancelled = true; this.asked?.kill?.("SIGINT"); resolve(); }; });
    try {
      // Without an answer the scan is tried with what every scanner has.
      await Promise.race([cancelled, this.scannerOptions(request.device).catch(error => this.log?.info?.("The scanner didn't say what it can do", { code: error.code }))]);
    } finally { this.opening = null; }
    return opening.cancelled ? this.state() : this.begin(request);
  }

  refuseWhileBusy() {
    if (this.scan?.running || this.changing || this.opening) throw failure("SCAN_IN_PROGRESS", "A scan is already running");
    if (this.unsaved) throw failure("SCAN_PAGES_UNSAVED", "Scanned pages are not saved yet: save them again or drop them first");
  }

  begin({ device, resolution, mode, source, pageSize, kind = "png", addTo }) {
    this.refuseWhileBusy();
    if (addTo && (kind !== "pdf" || this.document?.id !== addTo || this.document.kind !== "pdf")) throw failure("SCAN_DOCUMENT_GONE", "The document to add to is not open any more");
    const options = this.options.get(device);
    source ||= options?.sources.find(name => !isFeeder(name)) || options?.sources[0];
    const args = scanArguments({ device, resolution, mode, source, pageSize }, options);
    const scan = this.scan = { id: randomUUID(), status: "scanning", running: true, page: 1, progress: null, pagesAdded: 0 };
    scan.ended = this.work(scan, { args, resolution, mode, kind, addTo, feeder: isFeeder(source) });
    return this.state();
  }

  finished() { return Promise.resolve(this.scan?.ended).then(() => this.state()); }

  async work(scan, { args, resolution, mode, kind, addTo, feeder }) {
    const work = path.join(this.cache, scan.id);
    let task = null;
    try {
      try {
        task = this.tasks?.createTask("scan-document", "Scanning", { title: "Scanning", appId: "org.appmage.Scanner", appName: "Scanner", onCancel: () => this.cancel() }) || null;
      } catch (error) { this.log?.warn?.("The scan is not in the list of background tasks", { code: error.code }); }
      scan.tell = changes => {
        Object.assign(scan, changes);
        const progress = Math.floor(scan.progress || 0);
        if (task && (task.status !== "running" || task.progress !== progress)) this.tasks.updateTask(task, { status: "running", progress });
      };
      await mkdir(work, { recursive: true, mode: 0o700 }).catch(error => { throw notSaved(error); });
      // A page of a PDF is a JPEG, so that a document stays small enough to send; black and white stays exact.
      const extension = kind === "pdf" && mode !== "Lineart" ? "jpg" : "png";
      args = [...args, `--format=${extension === "jpg" ? "jpeg" : "png"}`, "--progress", "--batch-print", `--batch=${path.join(work, `page-%04d.${extension}`)}`, ...(feeder ? [] : ["--batch-count=1"])];
      const { files, trouble } = await this.runScan(scan, args, resolution);
      if (scan.cancelled) throw failure("SCAN_CANCELLED", "The scan was cancelled");
      // Pages that came through before the trouble are kept; the trouble is still told.
      if (files.length) {
        scan.tell({ status: "saving" });
        if (task) task.controlBusy = true;
        await this.keep(scan, trouble, files.map(file => ({ id: `${scan.id.slice(0, 8)}-${path.basename(file, path.extname(file)).slice(5)}`, file, dpi: resolution })), { kind, addTo });
      }
      if (trouble) throw trouble;
      if (!files.length) throw failure("SCAN_FAILED", "The scanner sent no page");
      Object.assign(scan, { status: "done", progress: 100 });
      if (task) this.settle(task, { status: "completed", progress: 100, message: "Scanned" });
    } catch (error) {
      const cancelled = scan.cancelled && !scan.pagesAdded;
      Object.assign(scan, cancelled ? { status: "cancelled" } : { status: "failed", code: error.code || "SCAN_FAILED" });
      if (!cancelled) this.log?.warn?.("A scan failed", { code: scan.code, pages: scan.pagesAdded, detail: String(error.cause?.message || error.message).slice(0, 300) });
      if (task) this.settle(task, cancelled ? { status: "cancelled", message: "Cancelled" } : { status: "failed", message: "The scan failed", error: "The scan didn't finish. Open Scanner to see why." });
      if (!scan.pagesAdded && this.unsaved?.scan !== scan) await rm(work, { recursive: true, force: true }).catch(() => {});
    } finally { scan.running = false; delete scan.tell; delete scan.stop; }
  }

  settle(task, outcome) { task.controlBusy = false; this.tasks.updateTask(task, { ...outcome, endTime: Date.now() }); }

  /** Runs the scanning tool to its end. Resolves to the complete pages, and to what went wrong if something did. */
  runScan(scan, args, resolution) {
    const silent = this.silentMs ?? (resolution >= FINE_DPI ? SILENT_FINE_MS : SILENT_MS);
    return new Promise(resolve => {
      const files = [], timers = []; let printed = "", words = "", heard = Date.now(), problem = null;
      const child = this.start("scanimage", args, { env: childEnvironment({ LC_ALL: "C.UTF-8", LANGUAGE: "C" }), stdio: ["ignore", "pipe", "pipe"] });
      // The first signal asks the scanner to stop and lets it move its lamp back; the later ones end the program.
      const stop = scan.stop = () => {
        if (timers.length) return;
        child.kill("SIGINT");
        timers.push(setTimeout(() => child.kill("SIGINT"), SECOND_SIGNAL_MS), setTimeout(() => child.kill("SIGKILL"), KILL_MS));
      };
      if (scan.cancelled) stop();
      const watch = setInterval(() => { if (Date.now() - heard > silent) { problem ||= failure("SCANNER_SILENT", "The scanner stopped answering"); stop(); } }, Math.min(5000, silent));
      child.stdout.on("data", chunk => {
        heard = Date.now(); printed += chunk;
        const lines = printed.split("\n"); printed = lines.pop();
        files.push(...lines.filter(Boolean));
        if (files.length >= MAX_PAGES) { problem ||= failure("SCAN_TOO_LONG", "The scan has too many pages"); stop(); }
      });
      child.stderr.on("data", chunk => {
        heard = Date.now();
        const text = String(chunk), page = /.*Scanning page (\d+)/su.exec(text), progress = /.*Progress: ([\d.]+)%/su.exec(text);
        words = (words + text.replace(/Progress: [^\r]*\r/gu, "")).slice(-4096);
        if (page) scan.tell({ page: Number(page[1]), progress: null });
        if (progress) scan.tell({ progress: Math.min(100, Number(progress[1])) });
      });
      const end = (code, error) => {
        clearInterval(watch); timers.forEach(clearTimeout);
        // An empty feeder is how a feeder's scan ends; without a page before it, it is the trouble.
        const said = scanTrouble(words), normal = code === 0 || (files.length > 0 && said === "SCAN_FEEDER_EMPTY");
        resolve({ files, trouble: problem || (error ? failure(error.code === "ENOENT" ? "SCANNERS_UNREADABLE" : "SCAN_FAILED", "The scanning tool did not start", error) : normal ? null : failure(said, "The scanner stopped with an error", new Error(words.trim()))) });
      };
      child.once("error", error => end(null, error));
      child.once("close", code => end(code));
    });
  }

  /** Cancels the running scan and waits until it has stopped. Its pages are dropped, those of earlier scans stay. */
  async cancel() {
    const { scan } = this;
    if (this.opening) {
      this.opening.cancel();
      this.scan = { id: randomUUID(), status: "cancelled", page: 1, progress: null, pagesAdded: 0 };
      return { cancelled: true };
    }
    if (!scan?.running || scan.status !== "scanning") return { cancelled: false };
    scan.cancelled = true;
    scan.stop?.();
    await scan.ended;
    return { cancelled: scan.status === "cancelled" };
  }

  /** Saves the pages up to the first one that is cut or empty, and then tells about that one. */
  async keep(scan, trouble, pages, request) {
    const good = []; let cut = null;
    for (const page of pages) {
      try { readPicture(await readFile(page.file)); good.push(page); }
      catch (error) { cut = error.code === "PAGE_UNREADABLE" ? error : notSaved(error); break; }
    }
    if (good.length) await this.save({ scan, pages: good, trouble: trouble || cut, ...request });
    if (cut) throw cut;
  }

  /** Pages that can't be saved now wait in the cache, with what else went wrong in their scan. */
  async save(work) {
    const { scan, pages, kind, addTo } = work, left = [...pages];
    try {
      await mkdir(this.folder, { recursive: true });
      if (kind === "pdf") {
        const before = addTo && this.document?.id === addTo ? this.document : { id: scan.id, kind, pages: [], folders: [] };
        this.document = await this.savePdf({ ...before, folders: [...before.folders, scan.id], pages: [...before.pages, ...pages] });
        scan.pagesAdded = pages.length;
        return this.prune();
      }
      const document = this.document?.id === scan.id ? this.document : { id: scan.id, kind, pages: [], folders: [] };
      for (const page of pages) {
        const target = await this.publish(async temporary => {
          await copyFile(page.file, temporary, constants.COPYFILE_EXCL);
          const copy = await open(temporary, "r+");
          try { await copy.chmod(0o600); await copy.sync(); } finally { await copy.close(); }
        }, "png");
        await unlink(page.file).catch(() => {});
        document.pages.push({ ...page, file: target, path: target });
        this.document = Object.assign(document, { path: target, fileBytes: (await stat(target)).size });
        scan.pagesAdded += 1;
        left.shift();
      }
      await this.prune();
    } catch (error) {
      this.unsaved = { ...work, pages: left };
      throw notSaved(error);
    }
  }

  /** Another try for the pages that couldn't be saved: there is room again, or the folder can be written again. */
  async saveAgain() {
    if (this.scan?.running || this.changing || this.opening) throw failure("SCAN_IN_PROGRESS", "A scan is running");
    const { unsaved } = this;
    if (!unsaved) throw failure("SCAN_NOTHING_UNSAVED", "Every scanned page is saved");
    this.changing = true;
    this.unsaved = null;
    try {
      await this.save(unsaved);
      Object.assign(unsaved.scan, unsaved.trouble ? { status: "failed", code: unsaved.trouble.code } : { status: "done", code: null });
    } catch (error) {
      Object.assign(unsaved.scan, { status: "failed", code: error.code });
      throw error;
    } finally { this.changing = false; }
    return this.state();
  }

  /** Writes the whole document. Its file is replaced only while it is still the one that was written here. */
  async savePdf(document) {
    const file = await this.publish(temporary => writeImagePdf(temporary, document.pages), "pdf", document.path && document);
    const saved = await stat(file);
    return { ...document, path: file, fileBytes: saved.size, saved };
  }

  /** Still the file that was written here? Without hard links (FAT) a file has no lasting inode number. */
  async untouched({ path: file, saved }) {
    const now = await lstat(file).catch(() => null);
    return Boolean(now?.isFile()) && ["size", "mtimeMs", ...(this.noLinks ? [] : ["ino", "ctimeMs"])].every(name => now[name] === saved[name]);
  }

  /**
   * `write` fills a file beside the target; the target then appears complete. A new one never replaces another. `replace`
   * is the document whose file is written again: it is compared after the writing, which takes seconds for many pages.
   */
  async publish(write, extension, replace = null) {
    const temporary = path.join(this.folder, `.scan-${randomUUID()}.partial`);
    try {
      await write(temporary);
      if (replace && await this.untouched(replace)) { await rename(temporary, replace.path); await fsyncDir(this.folder); return replace.path; }
      const base = `Scan-${scanStamp(new Date())}`;
      for (let number = 1; number <= 1000; number += 1) {
        const target = path.join(this.folder, `${base}${number > 1 ? `-${number}` : ""}.${extension}`);
        try { await this.appear(temporary, target); await fsyncDir(this.folder); return target; } catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      throw failure("EEXIST", "No free name for the scan");
    } finally { await unlink(temporary).catch(() => {}); }
  }

  /** Gives the finished file its name, unless another file has it. FAT and some network folders know no links. */
  async appear(temporary, target) {
    if (!this.noLinks) {
      try { return await link(temporary, target); } catch (error) { if (!NO_LINKS.has(error.code)) throw error; }
      this.noLinks = true;
    }
    const taken = await open(target, "wx", 0o600);   // EEXIST when the name is taken
    await taken.close();
    try { await rename(temporary, target); } catch (error) { await unlink(target).catch(() => {}); throw error; }
  }

  async removePage({ documentId, pageId }) {
    this.refuseWhileBusy();
    const { document } = this;
    if (document?.id !== documentId || document.kind !== "pdf" || !document.pages.some(page => page.id === pageId)) throw failure("SCAN_DOCUMENT_GONE", "This page is not in the document at hand");
    if (document.pages.length === 1) throw failure("SCAN_LAST_PAGE", "A document keeps at least one page");
    this.changing = true;
    try { this.document = await this.savePdf({ ...document, pages: document.pages.filter(page => page.id !== pageId) }); }
    catch (error) { throw notSaved(error); } finally { this.changing = false; }
    return this.state();
  }

  /** Gives up the pages that couldn't be saved. The document at hand stays. */
  async dropUnsaved() {
    if (this.scan?.running || this.changing || this.opening) throw failure("SCAN_IN_PROGRESS", "A scan is running");
    if (this.scan === this.unsaved?.scan) this.scan = null;
    this.unsaved = null;
    await this.prune();
    return this.state();
  }

  /** The next scan begins a new document; the saved file stays where it is. */
  async close() {
    this.refuseWhileBusy();
    this.scan = this.document = null;
    await this.prune();
    return this.state();
  }

  /** Only the pages of the document at hand stay in the cache. */
  async prune() {
    const wanted = [...(this.document?.folders || []), this.unsaved?.scan.id];
    for (const name of await readdir(this.cache).catch(() => [])) if (!wanted.includes(name)) await rm(path.join(this.cache, name), { recursive: true, force: true }).catch(() => {});
  }

  async preview({ documentId, pageId }) {
    const page = this.document?.id === documentId && this.document.pages.find(item => item.id === pageId);
    if (!page) throw failure("SCAN_DOCUMENT_GONE", "This page is not in the document at hand");
    const small = path.join(this.cache, `${page.id}.webp`);
    await mkdir(this.cache, { recursive: true, mode: 0o700 });
    if (!await stat(small).catch(() => null)) await this.thumbnail(page.file, small);
    return { mimeType: "image/webp", base64: (await readFile(small)).toString("base64") };
  }
}

/**
 * What a session that ended left behind: pages nobody can reach any more, and unfinished files. Called when the
 * session server starts, before a scan can begin.
 */
export async function clearScanLeftovers({ folder = null, log = null, cache = path.join(userCacheHome(process.env), "appmage", "scans") } = {}) {
  const failed = [], missed = error => { if (error.code !== "ENOENT") failed.push(error.code); };
  await rm(cache, { recursive: true, force: true }).catch(missed);
  const names = folder ? await readdir(folder).catch(error => { missed(error); return []; }) : [];
  for (const name of names) if (PARTIAL.test(name)) await unlink(path.join(folder, name)).catch(missed);
  if (failed.length) log?.warn?.("Old scanned pages could not all be removed", { codes: [...new Set(failed)] });
}

let cleared = null;
/** The same, once in the life of this process: a service that is started again must not take the pages at hand. */
export function scanLeftoversCleared(options) { return cleared ||= clearScanLeftovers(options); }

function scanStamp(now) {
  const two = value => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}`;
}
