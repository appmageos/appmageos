// One started helper for the renames of one call. Starting it takes longer than the rename, so with one per file 60 files
// needed 10 seconds. It gets the open folders of the call (open-places.js) with its start: the session server is closed to
// other programs on a release image, so nothing it starts can reach them later. A folder that was opened after the start
// means a new start. It ends when nothing came for a moment, and with the call.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";
import { childInput } from "../../../../user-session-server/src/runtime-kit/ChildInput.js";
import { forChild } from "./open-places.js";

const IDLE_MS = 2_000;
const START_TIMEOUT_MS = 10_000;
const STOP_MS = 3_000;
const OPEN_FOLDER = /^\/proc\/self\/fd\/\d+(?=\/|$)/u;

class RenameHelper {
  #child; #waiting = null; #idle = null; #paths; #closed;

  constructor(helperPath, folders) {
    this.ended = false;
    const given = forChild(folders);
    this.#paths = new Map(folders.map((folder, index) => [folder, given.args[index]]));
    this.#child = spawn("python3", ["-I", helperPath, "serve"], { stdio: ["pipe", "pipe", "ignore", ...given.stdio], env: childEnvironment() });
    this.#closed = new Promise((resolve) => { for (const event of ["error", "close"]) this.#child.once(event, () => { this.#end(); resolve(); }); });
    createInterface({ input: this.#child.stdout }).on("line", (line) => this.#waiting?.(line));
  }

  async start() { return (await this.#next(START_TIMEOUT_MS)) === '{"ready":true}'; }

  /** Whether it was given the open folder that this path starts at. */
  reaches(file) { const folder = OPEN_FOLDER.exec(file)?.[0]; return !folder || this.#paths.has(folder); }

  /** The helper's answer, or null when there was none: then nobody knows whether the entry was renamed. */
  async rename(policy, source, destination, { timeout }) {
    clearTimeout(this.#idle);
    const answer = this.#next(timeout);
    const there = (file) => file.replace(OPEN_FOLDER, (folder) => this.#paths.get(folder));
    if (!this.ended) childInput(this.#child).write(`${JSON.stringify([policy, there(source), there(destination)])}\n`);
    const line = await answer;
    if (!this.ended) this.#idle = setTimeout(() => { this.ended = true; childInput(this.#child).end(); }, IDLE_MS);
    return line;
  }

  /** Ends it and waits until it has let go of the folders, so that a disk can be ejected. One that is stuck on a dead disk can't be ended: the call goes on without it. */
  async stop() {
    this.#end();
    this.#child.kill("SIGKILL");
    let timer;
    await Promise.race([this.#closed, new Promise((resolve) => { timer = setTimeout(resolve, STOP_MS); })]);
    clearTimeout(timer);
  }

  #next(timeout) {
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { void this.stop(); }, timeout);
      this.#waiting = (line) => { clearTimeout(timer); this.#waiting = null; resolve(line); };
    });
  }

  #end() { this.ended = true; clearTimeout(this.#idle); this.#waiting?.(null); }
}

/** The renames of one call, for `publishEntry` and `moveEntry` (`renames`). Close it before the call's places. */
export class Renames {
  #places; #helper = null; #helperPath = null; #unusable = false; #busy = false;

  /** `places`: the call's OpenPlaces. Only their folders are given on: another open folder's number may soon be a different one. */
  constructor(places) { this.#places = places; }

  /**
   * { output }, where null means that the outcome is not known. Returns null, with nothing done, when the helper is at work or
   * can't be used for these paths; then the caller starts one of its own.
   */
  async rename(helperPath, policy, source, destination, { timeout }) {
    if (this.#busy || this.#unusable) return null;
    this.#busy = true;
    try {
      if (!await this.#ready(helperPath, [source, destination])) return null;
      return { output: await this.#helper.rename(policy, source, destination, { timeout }) };
    } finally { this.#busy = false; }
  }

  async #ready(helperPath, files) {
    if (this.#helper && !this.#helper.ended && this.#helperPath === helperPath && files.every((file) => this.#helper.reaches(file))) return true;
    const folders = await this.#places.openViews();
    if (files.some((file) => OPEN_FOLDER.test(file) && !folders.includes(OPEN_FOLDER.exec(file)[0]))) return false;
    await this.close();
    this.#helper = new RenameHelper(helperPath, folders);
    this.#helperPath = helperPath;
    if (await this.#helper.start()) return true;
    this.#unusable = true;
    await this.close();
    return false;
  }

  async close() { const helper = this.#helper; this.#helper = null; await helper?.stop(); }
}

/** Runs `work` with the renames of one call. */
export async function withRenames(places, work) {
  const renames = new Renames(places);
  try { return await work(renames); } finally { await renames.close(); }
}
