// One app's end-to-end script on a running system: `new LiveApp(...)`, `test(...)` per case, `finish()`.
// It adds no test framework: clicks, typing and keys in the app's window, in a dialog and on the panel come from a
// mouse and a keyboard the kernel knows; what only looks is an `os-cfg ui batch` step. The Assistant's way is the
// same app command its `os` tool runs (`os-cfg ui semantic`), and the last line printed is the result
// that scripts/qualify-app.mjs already reads. Runs in the guest, started by `just test-app-script`.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { semanticResult, sharedTabResult } from "./appmage-live-lib.mjs";
import { SHOWN, handle, realHands } from "./real-hands.mjs";

const exec = promisify(execFile);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How a case reaches its result. Every job of a script needs each of them once; test-apps-live.mjs shows a missing one as not run. */
export const WAYS = Object.freeze(["person", "assistant", "failure", "reopen"]);

/** Runs os-cfg and returns its JSON; a failed step becomes an error that names its reason. */
export function osCfg(uid, run = exec) {
  return async (args) => {
    try {
      const { stdout } = await run("os-cfg", [...args, "--uid", String(uid)], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
      return stdout.trim() ? JSON.parse(stdout) : null; // a method that returns nothing prints nothing
    } catch (cause) {
      let told;
      try { told = JSON.parse(cause.stdout); } catch { /* not a JSON answer: the message below says so */ }
      const step = told?.results?.find((item) => item.ok === false);
      throw Object.assign(new Error(step?.error || told?.error || cause.stderr || cause.message), { code: step?.code || told?.code });
    }
  };
}

/** The characters the test keyboard has. Any other text goes into the page by a script, and the case says so. */
const TYPED = /^[ -~]*$/u;
/** Code of a step that acts in the page, where a person would use the mouse or the keyboard. */
const ACTS = /\.(?:click|focus|select|requestSubmit|submit|dispatchEvent|setSelectionRange|execCommand)\s*\(|\.(?:value|checked|selected|innerText|textContent|scrollTop|currentTime)\s*=(?!=)/u;
const LOOKS = new Set(["wait", "sleep", "count", "text", "html", "attribute", "inspect", "active", "snapshot"]);
const KEYS = Object.freeze({ ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", " ": "Space", Spacebar: "Space", Control: "Control" });
/** What the page's own steps call a key, as the test keyboard takes it, or null when it hasn't that key. */
export function keyOf({ key, ctrl, shift, alt, meta }) {
  const name = KEYS[key] || key;
  if (typeof name !== "string" || !(/^[ -~]$/u.test(name) || /^(?:Escape|Backspace|Tab|Enter|Down|Up|Left|Right|Space|Home|End|Delete|Insert|PageUp|PageDown|F1[0-2]?|F[2-9])$/u.test(name))) return null;
  if (name === "+") return ctrl || alt || meta ? null : { modifiers: [], key: name, text: true }; // it joins the keys of one press, so it is typed
  if (/^[A-Z]$/u.test(name)) return keyOf({ key: name.toLowerCase(), ctrl, shift: true, alt, meta });
  return { modifiers: [ctrl && "Control", shift && "Shift", alt && "Alt", meta && "Super"].filter(Boolean), key: name };
}

/** A release image takes no clicks or typing from a script. What needs them is "not run" there, never passed or failed. */
const screenRefused = (error) => error?.code === "RAW_UI_DISABLED" || /RAW_UI_DISABLED|automation is development-only/u.test(String(error?.message));

export class LiveApp {
  /**
   * @param {{ uid: string, appId: string, name: string, cli?: Function, picture?: Function, pictures?: string, scratchRoot?: string }} options
   *   name: the app's name as a person types it in the launcher
   *   pictures: the run's own private folder, made and removed by test-app-script.sh; a picture shows the person's screen
   */
  constructor({ uid, appId, name, cli = null, hands = null, picture = null, pictures = process.env.APPMAGE_LIVE_PICTURES, scratchRoot = "/tmp" }) {
    if (!/^\d+$/u.test(uid || "")) throw new Error("The session's UID is needed");
    // A test that brings its own os-cfg has no screen: there the steps go to the page, unless it brings hands too.
    Object.assign(this, { uid, appId, name, cli: cli || osCfg(uid), hands: hands || (cli ? null : this.ownHands()), used: { real: 0, page: 0 }, takePicture: picture || ((file) => this.grim(file)), pictures, scratchRoot });
    this.cases = [];
    this.cleanups = [];
    this.appUndos = [];
    this.target = null;
    this.exactTarget = true;
  }

  rpc(method, params = {}) {
    return this.cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  }

  async until(probe, what, ms = 30_000, stopAt = () => false) {
    const end = Date.now() + ms;
    let last;
    for (;;) {
      try { const value = await probe(); if (value) return value; last = null; } catch (error) { if (stopAt(error)) throw error; last = error; }
      if (Date.now() >= end) throw new Error(`${what} (waited ${ms / 1000} s${last ? `; ${last.message}` : ""})`);
      await pause(150);
    }
  }

  async scratch() {
    if (!this.folder) this.folder = await mkdtemp(path.join(this.scratchRoot, "appmage-live-"));
    return this.folder;
  }

  ownHands() {
    const hands = realHands({ rpc: (...call) => this.rpc(...call), read: async (surface, code) => (await this.look(surface, [{ action: "eval", code }]))[0] });
    return { do: handle, chooseFile: (file) => hands.chooseFile(file), chooseFolder: (folder) => hands.chooseFolder(folder), saveFile: (file) => hands.saveFile(file), place: (surface, selector, spot, words) => (["shell:panel", "desktop"].includes(surface) ? hands.placeAtTop(surface, selector, spot, words) : surface === "shell:system_overlay" ? hands.placeOnOverlay(selector, spot, words) : hands.placeInWindow(this.target, selector, spot, words)) };
  }

  /**
   * Steps on one surface. In the app's window, in a menu or dialog, on the panel and on the desktop a click, typing and a key are the person's: the
   * real mouse goes to the element and presses there. What the test keyboard or mouse can't do, and every step on
   * another surface, is a script's in the page; `used` counts both, and a case with one of those isn't "by a person".
   */
  async steps(surface, steps) {
    const reachable = this.hands && (["shell:system_overlay", "shell:panel", "desktop"].includes(surface) || surface === this.target?.controllerInstanceId);
    const values = [];
    let looking = [];
    const look = async () => { if (looking.length) values.push(...await this.look(surface, looking)); looking = []; };
    for (const step of steps) {
      const acts = !LOOKS.has(step.action) && !(step.action === "eval" && !ACTS.test(step.code || ""));
      const real = acts && reachable ? this.asHands(step) : null;
      if (acts) this.used[real ? "real" : "page"]++;
      if (!real) { looking.push(step); continue; }
      await look();
      values.push(await real(surface));
    }
    await look();
    return values;
  }

  /** The step as mouse and keyboard do it: a function, or null when they can't. */
  asHands({ action, selector, value, append, optional, words, ...step }) {
    const click = (kind) => async (surface, ...then) => {
      try {
        // A person scrolls to it.
        await this.until(async () => (await this.look(surface, [{ action: "eval", code: `const e = ${SHOWN(selector, words)}; e?.scrollIntoViewIfNeeded?.(true); return Boolean(e);` }]))[0], `${words?.text || words || selector} is not shown`, step.timeout || 15_000, screenRefused);
        await this.hands.do([{ [kind]: await this.hands.place(surface, selector, step.at, words) }, ...then]);
        return true;
      } catch (error) { if (optional) return null; throw error; }
    };
    // `at`: a point in pixels from its corner instead of the middle; `words`: the one of these that says exactly this,
    // or { inside, text }: the one in the card or row that has this text.
    const KINDS = { click: "click", contextmenu: "rightClick", doubleclick: "doubleClick" };
    if (KINDS[action] && selector) return click(KINDS[action]);
    // From one element to another (`onto`), or from one point to another in the same one, in pixels from its corner.
    if (action === "drag" && selector) return async (surface) => {
      const from = await this.hands.place(surface, selector, step.from, words);
      await this.hands.do([{ drag: [from, await this.hands.place(surface, step.onto || selector, step.to)] }]);
      return true;
    };
    if (action === "type" && selector && TYPED.test(String(value ?? "").replaceAll("\n", ""))) {
      const text = String(value ?? "").split("\n").flatMap((line, at) => [...(at ? [{ key: "Enter" }] : []), ...(line ? [{ text: line }] : [])]);
      const day = /^(\d{4})-(\d\d)-(\d\d)$/u.exec(text.length === 1 && !append ? text[0].text : "");
      return async (surface) => {
        // A slider has nothing to type into: a click takes it, then the keys go up from its beginning.
        const slider = /^\d+$/u.test(String(value ?? "")) && (await this.look(surface, [{ action: "eval", code: `const e = document.querySelector(${JSON.stringify(selector)}); return e?.type === "range" ? [Number(e.min || 0), e.step === "any" ? 1 : Number(e.step || 1)] : null;` }]))[0];
        if (slider) return click("click")(surface, { key: "Home" }, ...Array.from({ length: Math.round((Number(value) - slider[0]) / slider[1]) }, () => ({ key: "Right" })));
        // A date field takes its parts one after the other, in the order it shows them, never "2027-01-15", with a slash after each.
        const order = day && (await this.look(surface, [{ action: "eval", code: `const e = document.querySelector(${JSON.stringify(selector)}); return e?.type === "date" ? new Intl.DateTimeFormat().formatToParts(new Date()).map((part) => part.type) : null;` }]))[0];
        if (order) {
          const parts = { year: day[1], month: day[2], day: day[3] };
          await click("click")(surface, ...Array.from({ length: 3 }, () => ({ key: "Left" })), { text: order.filter((part) => parts[part]).map((part) => parts[part]).join("/") });
          await this.until(async () => (await this.look(surface, [{ action: "eval", code: `return document.querySelector(${JSON.stringify(selector)}).value === ${JSON.stringify(day[0])};` }]))[0], `${selector} did not take ${day[0]}`, 3000);
          return true;
        }
        return click("click")(surface, ...(append ? [{ key: append === "start" ? "Control+Home" : "Control+End" }] : [{ key: "Control+a" }, { key: "Backspace" }]), ...text);
      };
    }
    if (action === "clear" && selector) return (surface) => click("click")(surface, { key: "Control+a" }, { key: "Backspace" });
    // A box that already is as wanted is left alone.
    if (action === "check" && selector) return async (surface) => {
      const [now] = await this.look(surface, [{ action: "wait", selector, timeout: step.timeout || 15_000 }, { action: "eval", code: `return document.querySelector(${JSON.stringify(selector)}).checked;` }]).then((all) => all.slice(-1));
      return now === (value !== false) ? true : click("click")(surface);
    };
    // The list opens with a click; up and down go to the choice, Enter takes it.
    if (action === "select" && selector) return async (surface) => {
      const read = async (code) => (await this.look(surface, [{ action: "eval", code: `const box = document.querySelector(${JSON.stringify(selector)}); ${code}` }]))[0];
      // The heading of a group takes an arrow key too.
      const away = await this.until(async () => { const found = await read(`if (!box) return null; const open = [...box.querySelectorAll("option, optgroup")].filter((item) => !item.disabled && !item.hidden), to = open.findIndex((item) => item.matches("option") && item.value === ${JSON.stringify(String(value ?? ""))}); return to < 0 ? null : { steps: to - open.indexOf(box.selectedOptions[0]) };`); return found; }, `${selector} has no choice ${value}`, step.timeout || 15_000, screenRefused);
      if (!away.steps) return true;
      await click("click")(surface, { wait: 0.7 }, ...Array.from({ length: Math.abs(away.steps) }, () => ({ key: away.steps > 0 ? "Down" : "Up" })), { key: "Enter" });
      await this.until(() => read(`return box.value === ${JSON.stringify(String(value ?? ""))};`), `${selector} did not take ${value}`, 3000);
      return true;
    };
    const key = action === "key" && keyOf({ ...step });
    if (!key) return null;
    return async (surface) => {
      // A key goes to what has the keyboard. Another element gets it first by a click, as a person does it;
      // one that can't have it (the paper of a drawing) hears the key as the window does.
      const [here] = selector && selector !== "body" ? await this.look(surface, [{ action: "eval", code: `const e = document.querySelector(${JSON.stringify(selector)}); const now = document.activeElement, writes = now?.matches("input, textarea, select, [contenteditable]"); return Boolean(e && (e.contains(now) || (!writes && !e.isContentEditable && e.tabIndex < 0)));` }]) : [true];
      const press = key.text ? { text: key.key } : { key: [...key.modifiers, key.key].join("+") };
      if (here) await this.hands.do([press]); else await click("click")(surface, press);
      return true;
    };
  }

  /** `os-cfg ui batch` steps in the page of one surface, as they are. */
  async look(surface, steps) {
    const file = path.join(await this.scratch(), `${randomUUID()}.json`);
    await writeFile(file, JSON.stringify({ steps }));
    const answer = await this.cli(["ui", "batch", file, "--surface", surface]);
    const broken = answer.results?.find((item) => item.ok === false);
    if (answer.ok !== true || broken) throw new Error(broken?.error || "A step on the screen failed");
    return answer.results.map((item) => item.value);
  }

  /** Steps in the app's own window. */
  person(steps) {
    if (!this.target) throw new Error(`${this.name} is not open`);
    return this.steps(this.target.controllerInstanceId, steps);
  }

  /** The file dialog of the system, once a step has opened it: the person goes to the file, or types a name to save under. */
  chooseFile(file) { this.used.real++; return this.hands.chooseFile(file); }
  chooseFolder(folder) { this.used.real++; return this.hands.chooseFolder(folder); }
  saveFile(file) { this.used.real++; return this.hands.saveFile(file); }

  /** Fills the screen with the app's window, clicks its middle and types there as a person does. Only small letters and spaces. */
  async typeWithRealKeys(text) {
    const window = (await this.windows()).find((item) => item.windowInstanceId === this.target.windowInstanceId);
    if (!window) throw new Error(`${this.name} is not open`);
    for (const action of ["maximize", "focus"]) await this.rpc("DesktopWindowRpc.performAction", { id: window.id, action });
    await pause(1000);
    await this.realKeys(0.5, 0.55, text);
  }

  /** A click at a place of the screen (x and y from 0 to 1), then words (^ is Caps Lock, < Backspace), from a keyboard and a mouse the kernel knows: what a page can tell from a script. */
  realKeys(x, y, text) { this.used.real++; return handle([{ click: [x, y] }, ...[...text].map((c) => (c === "^" ? { key: "CapsLock" } : c === "<" ? { key: "Backspace" } : { text: c }))]); }
  /** Turns the wheel of that mouse, downwards, over a place of the screen (x and y from 0 to 1). Nothing is clicked. */
  turnRealWheel(x, y, notches = 3) { this.used.real++; return handle([{ move: [x, y] }, { wheel: notches }]); }

  /** A click with the mouse on a button of an open menu or question that takes no click from a script. That surface begins below the panel. */
  async clickWithRealMouse(selector) {
    const place = `const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return box?.width ? [(box.x + box.width / 2 + screen.width - innerWidth) / screen.width, (box.y + box.height / 2 + screen.height - innerHeight) / screen.height] : null;`;
    let last = null;
    const at = await this.until(async () => {
      const [now] = await this.overlay([{ action: "eval", code: place }]);
      const still = now && JSON.stringify(now) === JSON.stringify(last); // it may still be sliding in
      last = now;
      return still && now;
    }, `${selector} is not on the screen`, 10_000);
    await this.realKeys(at[0], at[1], "");
  }

  /** Steps in the open menu or dialog. */
  overlay(steps) { return this.steps("shell:system_overlay", steps); }

  /** The Assistant's way: the app command its `os` tool runs for "do app:<id>:<command>". */
  async assistant(command, input = {}) {
    const answer = await this.cli(["ui", "semantic", JSON.stringify(this.target), "command", command, "--value", JSON.stringify(input)]);
    return (/^app\.tabs?\./u.test(command) ? sharedTabResult : semanticResult)(answer, this.target, command).data;
  }

  windows() { return this.rpc("DesktopWindowRpc.listWindows").then((all) => all.filter((item) => item.appId === this.appId)); }

  /** Chooses a file in the engine's own file window, which a page's file field opens: its path is typed there. */
  async chooseInFileWindow(file) {
    const open = async () => (await this.rpc("DesktopWindowRpc.listWindows")).some((item) => item.appId === "shell" && /^Select Files?$/u.test(item.title));
    await this.until(open, "No file window opened", 20_000);
    await this.hands.do([{ wait: 1 }, { text: file }, { wait: 0.8 }, { key: "Enter" }, { wait: 1 }]);
    this.used.real += 1;
    await this.until(async () => !(await open()), "The file window is still open", 20_000);
  }

  /**
   * Opens the engine's print window with ACT and closes it with Escape. The page stands still as long as it is open, so
   * ACT ends with the click or the keys, and nothing asks the page before the window is gone.
   */
  async printWindow(act) {
    const open = async () => (await this.rpc("DesktopWindowRpc.listWindows")).some((item) => item.appId === "shell" && item.title === "Print");
    const work = act().catch(() => {}); // it may still wait for the page's answer
    await this.until(open, "No print window opened", 20_000);
    await this.hands.do([{ wait: 1 }, { key: "Escape" }, { wait: 1 }]);
    this.used.real += 1;
    await this.until(async () => !(await open()), "The print window is still open", 20_000);
    await work;
  }

  /** From here on every window of the app was opened by this script, so one that is open at the end was left behind. */
  async startsClosed() {
    if ((await this.windows()).length) throw new Error(`${this.name} is already open; this script starts and ends with it closed`);
    this.wasClosed = true;
  }

  /** Opens the app as a person does: the apps button, the name typed, a click on the app. */
  async openFromLauncher() {
    await this.startsClosed();
    await this.fromLauncher().catch(async (error) => {
      if (!screenRefused(error)) throw error;
      // The Assistant's cases can still run: they need the open app, not the screen.
      await this.rpc("DesktopAppRegistryRpc.launchApp", { id: this.appId });
      this.screenless = error;
    });
    this.target = await this.until(async () => {
      // An app that brings back its windows (Browser) may open several: the person works in the one in front.
      const several = this.restoresWindows ? await this.windows() : [], front = several.length > 1 && several.find((window) => window.active);
      if (several.length > 1 && !front) return null;
      const found = await this.cli(["ui", "resolve", ...(front ? ["--window", front.windowInstanceId] : ["--app-id", this.appId]), "--command", "app.menu.invoke"]);
      return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map((key) => [key, found[key]]));
    }, `${this.name} did not become ready`, 30_000);
    // On a slow computer the window is there before its component has said what can be read.
    await this.until(() => this.cli(["ui", "resolve", "--app-id", this.appId, "--command", "app.state.read"]).catch((error) => { if (/multiple live component/u.test(error.message)) return true; throw error; }), "nothing to read", 25_000).catch(() => {});
    const mine = await this.windows();
    this.exactTarget &&= (mine.length === 1 || Boolean(this.restoresWindows)) && mine.some((window) => window.windowInstanceId === this.target.windowInstanceId);
    if (!this.exactTarget) throw new Error(`The window that opened is not the only ${this.name} window`);
    if (this.screenless) throw this.screenless;
  }

  /** The welcome of a new account lies over every window: a person says "Not now" before anything else. */
  async pastWelcome() {
    const skip = '[data-tour="skip"]';
    const [shown] = await this.look("shell:system_overlay", [{ action: "count", selector: skip }]);
    if (shown) await this.overlay([{ action: "click", selector: skip }, { action: "wait", selector: skip, state: "absent", timeout: 15_000 }]);
  }

  async fromLauncher() {
    // A screen that went dark has no size: moving the mouse wakes it, as a person does.
    if (this.hands) { await this.hands.do([{ move: [0.5, 0.5] }, { wait: 0.2 }, { move: [0.52, 0.5] }]); await this.until(async () => (await this.look("desktop", [{ action: "eval", code: "return screen.width > 0;" }]))[0], "The screen stays dark", 20_000); }
    if (this.hands) await this.pastWelcome();
    const buttons = '[data-action="launcher"]';
    const shown = await this.until(async () => {
      const [count] = await this.steps("shell:panel", [{ action: "count", selector: buttons }]);
      return count > 0;
    }, "The panel has no apps button", 30_000, screenRefused);
    if (!shown) return;
    // A theme may show the dock's own apps button instead of the panel's: click the one that can be seen.
await this.steps("shell:panel", [{ action: "click", selector: buttons }]);
    const row = `.os-omnisearch-item[data-id="apps:${this.appId}"]`;
    await this.overlay([
      { action: "wait", selector: ".os-launcher-search", state: "visible", timeout: 15_000 },
      { action: "type", selector: ".os-launcher-search", value: this.name },
      { action: "wait", selector: row, state: "visible", timeout: 15_000 },
      { action: "click", selector: row },
    ]);
  }

  async close() {
    const all = await this.windows(), window = all.find((item) => item.windowInstanceId === this.target?.windowInstanceId) || all[0];
    for (const one of this.restoresWindows ? all : [window].filter(Boolean)) await this.rpc("DesktopWindowRpc.performAction", { id: one.id, action: "close" });
    await this.until(async () => (await this.windows()).length === 0, `${this.name} did not close`);
    this.target = null;
  }

  /** Undo of something this script made; run last made, first undone, whatever happened before. */
  cleanup(undo) { this.cleanups.push(undo); }
  /** Undo that asks the app itself (a setting, a pin): it runs while the app is still open. */
  whileOpen(undo) { this.appUndos.push(undo); }

  /** @param {string} name what is tried, in plain words  @param {{ job: string | string[], way: string }} about  the job, or all jobs whose result the case checks  @param {Function} run */
  async test(name, { job, way, again = false }, run) {
    if (!WAYS.includes(way)) throw new Error(`Unknown way: ${way}`);
    if (again) (this.toRepeat ||= []).push({ name, job, run });
    const started = Date.now();
    const record = { name, job, way, status: "passed" };
    this.cases.push(record);
    this.used = { real: 0, page: 0 };
    if (this.stopped) return Object.assign(record, { status: "not run", reason: this.stopped });
    try { await run(); } catch (error) {
      // What this computer lacks is no fault: the script says it with `notHere`.
      if (error?.notHere) return Object.assign(record, { status: "not run", reason: error.message, ms: Date.now() - started });
      if (screenRefused(error)) {
        if (!this.target) this.stopped = `${this.name} is not open after "${name}"`;
        return Object.assign(record, { status: "not run", reason: "A release image takes no clicks or typing from a script", ms: Date.now() - started });
      }
      Object.assign(record, { status: "failed", reason: String(error?.message || error).slice(0, 600) });
      record.picture = await this.failurePicture(this.cases.length).catch((problem) => { record.pictureProblem = problem.message; return undefined; });
      // A launcher, menu, question or file window left open would be in the way of the next check, and of the next app.
      for (const [lane, component] of [...(this.target ? [] : [["interactive", "launcher"]]), ["interactive", "context_menu"], ["modal", "resource_picker"], ["modal", "dialog"]]) await this.rpc("DesktopWindowRpc.dismissTransientSurface", { lane, component, reason: "test-ended" }).catch(() => {});
      // Without its window nothing after this can be judged.
      if (!this.target) this.stopped = `${this.name} is not open after "${name}"`;
    }
    record.ms = Date.now() - started;
    record.input = inputOf(this.used);
    return record;
  }

  /** Closes the app, opens it, and does every case marked `again` once more: each job also works after that, not only a kept state. `ready` goes back to the page they start on. */
  async again(ready) {
    if (this.stopped) return;
    await this.close(); await this.openFromLauncher(); await ready?.();
    for (const { name, job, run } of this.toRepeat || []) await this.test(`Closed and opened again: ${name}`, { job, way: "reopen" }, run);
  }

  /** For a case that finds out while it runs that this computer lacks what it needs: it is "not run", with the reason. With `rest` so is everything after it. */
  notHere(reason, { rest = false } = {}) { if (rest) this.stopped = reason; throw Object.assign(new Error(reason), { notHere: true }); }

  /** What this script can't try on this machine, and why. It never counts as passed. */
  notRun(name, { job, way }, reason) { this.cases.push({ name, job, way, status: "not run", reason }); }

  /** A picture for somebody to look at: what a script can't judge, such as a sign the engine draws itself. */
  async failurePicture(number) {
    if (!this.pictures) throw new Error("Started without a private folder for pictures; use just test-app-script");
    const file = path.join(this.pictures, `${this.appId}-${number}-${randomUUID().slice(0, 8)}.png`);
    await this.takePicture(file);
    return file;
  }

  /** A program that takes a picture, as the person whose screen it is. */
  async grimAsPerson(args, options) {
    const runtime = `/run/user/${this.uid}`;
    const display = (await readdir(runtime)).find((name) => /^wayland-\d+$/u.test(name));
    if (!display) throw new Error("The session has no screen");
    return exec("setpriv", ["--reuid", this.uid, "--regid", String((await stat(runtime)).gid), "--clear-groups", "env", `XDG_RUNTIME_DIR=${runtime}`, `WAYLAND_DISPLAY=${display}`, "grim", ...args], { timeout: 20_000, ...options });
  }

  /** How bright the whole screen is now, 0 (black) to 1 (white). Quick enough to be asked again and again. */
  async brightness() {
    const { stdout } = await this.grimAsPerson(["-t", "ppm", "-s", "0.05", "-"], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
    const pixels = stdout.subarray(20); // behind the short header
    return pixels.reduce((sum, value) => sum + value, 0) / pixels.length / 255;
  }

  async grim(file) {
    const runtime = `/run/user/${this.uid}`;
    const own = path.join(runtime, `appmage-live-${randomUUID()}.png`);
    try {
      await this.grimAsPerson([own]);
      await exec("cp", ["--no-preserve=all", own, file]);
    } finally { await rm(own, { force: true }); }
  }

  /** Shift, which does nothing by itself, has to reach the window: once every key was dead after a script had run. */
  async keyboardWorks() {
    const window = this.target?.controllerInstanceId;
    // A tool of the desktop itself (Screenshot) has no window that could get a key.
    if (!window || this.target.surfaceKind === "shell" || !this.hands || !this.cases.some((item) => item.input === "real")) return;
    const page = async (code) => (await this.look(window, [{ action: "eval", code }]))[0];
    await page('window.__shift = 0; window.addEventListener("keydown", (event) => { if (event.key === "Shift") window.__shift += 1; }, true); return true;');
    for (let round = 0; round < 3; round += 1) {
      const [{ id } = {}] = (await this.windows()).filter((item) => item.windowInstanceId === this.target.windowInstanceId);
      if (id) await this.rpc("DesktopWindowRpc.performAction", { id, action: "focus" });
      await this.hands.do([{ wait: 0.5 }, { key: "Shift" }]);
      if (await page("return window.__shift;")) return;
    }
    throw new Error("DEAD KEYBOARD: no key reaches the window any more. Save the shell's log before the machine is stopped");
  }

  /** Closes, cleans up and prints the result. */
  async finish() {
    const left = [];
    const closed = async () => { if (this.wasClosed && (await this.windows()).length) throw new Error(`A window of ${this.name} is still open`); };
    for (const undo of [() => this.keyboardWorks(), ...this.appUndos.reverse().map((undo) => async () => { if (!this.target) await this.openFromLauncher(); await undo(); }), () => (this.target ? this.close() : null), ...this.cleanups.reverse(), closed, () => (this.folder ? rm(this.folder, { recursive: true, force: true }) : null)]) {
      try { await undo(); } catch (error) { left.push(error.message); }
    }
    const result = resultOf({ appId: this.appId, cases: this.cases, left, exactTarget: this.exactTarget });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.passed) process.exitCode = 1;
    return result;
  }
}

/** What a case used: "real" mouse and keyboard only, "page" when a script did any step in a page, "none" when it touched no screen. */
export const inputOf = ({ real, page }) => (page ? "page" : real ? "real" : "none");

/** The line qualify-app.mjs reads: a job counts only when every one of its cases passed. */
export function resultOf({ appId, cases, left = [], exactTarget = true }) {
  const jobs = [...new Set(cases.flatMap((item) => item.job))].filter((job) => cases.every((item) => ![item.job].flat().includes(job) || item.status === "passed"));
  const all = cases.length > 0 && cases.every((item) => item.status === "passed");
  const did = (way) => cases.some((item) => item.way === way && item.status === "passed");
  const gates = [["human-binding", did("person")], ["semantic", did("assistant")], ["verification", all], ["negative", did("failure")], ["lifecycle", did("reopen")], ["cleanup", !left.length]].filter(([, met]) => met).map(([gate]) => gate);
  return { passed: all && !left.length && exactTarget, appId, cases, left, qualification: { cleanup: !left.length, exactTarget, jobs, gates } };
}
