// A keyboard and a mouse that the kernel knows, for what a page takes only from a person: Allow, a file dialog, a
// password of the script's own. Runs as root on the test machine. The stored password of an account is never typed here:
// that is `just instance`'s own part (scripts/just/instance-login.sh).
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Reads its steps as JSON, one list a line, and answers each with a line: {"click":[x,y]}, {"key":"Enter","hold":seconds}, {"down":"a"} and later {"up":"a"}, {"fast":"small letters, no letter twice in a row, each pressed before the one before is let go"}, {"rightClick":[x,y]}, {"doubleClick":[x,y]} or only {"move":[x,y]} with x and y from 0 to 1 of the screen, {"drag":[[x,y],[x,y]]}, {"wheel":notches downwards}, {"text":"…"}, {"key":"Control+a"}, {"wait":seconds}. */
const DEVICES = `import fcntl, json, os, struct, sys, time
ROWS = (("1234567890-=", 2), ("qwertyuiop[]", 16), ("asdfghjkl;'\`", 30), ("\\\\zxcvbnm,./", 43))
PLAIN = {c: k for row, first in ROWS for k, c in enumerate(row, first)} | {" ": 57}
SHIFTED = dict(zip("!@#$%^&*()_+{}:\\"~|<>?", "1234567890-=[];'\`\\\\,./"))
NAMED = {"Escape": 1, "Backspace": 14, "Tab": 15, "Enter": 28, "Control": 29, "Shift": 42, "Alt": 56, "CapsLock": 58, "Down": 108, "Up": 103, "Left": 105, "Right": 106, "Super": 125, "Space": 57, "PageUp": 104, "PageDown": 109, "Home": 102, "End": 107, "Delete": 111, "Insert": 110, **{f"F{n}": 58 + n for n in range(1, 11)}, "F11": 87, "F12": 88}
def device(name, keys, pointer):
    f = os.open("/dev/uinput", os.O_WRONLY); code = lambda n: 1 << 30 | 4 << 16 | 0x55 << 8 | n; top = [0] * 64
    fcntl.ioctl(f, code(100), 1)
    for k in keys: fcntl.ioctl(f, code(101), k)
    if pointer:
        fcntl.ioctl(f, code(100), 3)
        for axis in (0, 1): fcntl.ioctl(f, code(103), axis); top[axis] = 65535
        fcntl.ioctl(f, code(100), 2); fcntl.ioctl(f, code(102), 8)
    os.write(f, struct.pack("80sHHHHi", name, 3, 1, 1, 1, 0) + struct.pack("64i", *top) + bytes(768)); fcntl.ioctl(f, 0x55 << 8 | 1); return f
def send(f, *events): os.write(f, b"".join(struct.pack("llHHi", 0, 0, *e) for e in (*events, (0, 0, 0)))); time.sleep(.03)
keyboard, mouse = device(b"appmage-live-keyboard", range(1, 128), False), device(b"appmage-live-mouse", [272, 273], True); time.sleep(1.5)
def press(codes, hold=0):
    for c in codes: send(keyboard, (1, c, 1))
    time.sleep(hold)
    for c in reversed(codes): send(keyboard, (1, c, 0))
def codes(name): return [c for k in name.split("+") for c in ([42, PLAIN[SHIFTED[k]]] if k in SHIFTED else [NAMED.get(k) or PLAIN[k]])]
def act(steps):
    for step in steps:
        at = next((step[k] for k in ("click", "rightClick", "doubleClick", "move") if k in step), None)
        if at:
            x, y = (round(float(v) * 65535) for v in at); send(mouse, (3, 0, x - 400), (3, 1, y - 400)); send(mouse, (3, 0, x), (3, 1, y)); time.sleep(.3)
            if "move" in step: continue
            for _ in range(2 if "doubleClick" in step else 1): button = 273 if "rightClick" in step else 272; send(mouse, (1, button, 1)); send(mouse, (1, button, 0))
            time.sleep(.5)
        elif "drag" in step:
            (a, b), (c, d) = ([round(float(v) * 65535) for v in at] for at in step["drag"])
            send(mouse, (3, 0, a - 400), (3, 1, b - 400)); send(mouse, (3, 0, a), (3, 1, b)); time.sleep(.3); send(mouse, (1, 272, 1)); time.sleep(.2)
            for n in range(1, 21): send(mouse, (3, 0, a + (c - a) * n // 20), (3, 1, b + (d - b) * n // 20))
            time.sleep(.4); send(mouse, (1, 272, 0)); time.sleep(.5)
        elif "wheel" in step:
            for _ in range(int(step["wheel"])): send(mouse, (2, 8, -1))
        elif "text" in step:
            for c in step["text"]:
                upper = c in SHIFTED or c.isupper(); press(([42] if upper else []) + [PLAIN[SHIFTED.get(c, c.lower())]])
        elif "key" in step: press(codes(step["key"]), step.get("hold", 0))
        elif "down" in step: [send(keyboard, (1, c, 1)) for c in codes(step["down"])]
        elif "up" in step: [send(keyboard, (1, c, 0)) for c in codes(step["up"])]
        elif "fast" in step:
            last = None
            for c in (*step["fast"], None):
                if c: os.write(keyboard, b"".join(struct.pack("llHHi", 0, 0, *e) for e in ((1, PLAIN[c], 1), (0, 0, 0)))); time.sleep(.008)
                if last and last != c: os.write(keyboard, b"".join(struct.pack("llHHi", 0, 0, *e) for e in ((1, PLAIN[last], 0), (0, 0, 0)))); time.sleep(.008)
                last = c
        elif "wait" in step: time.sleep(step["wait"])
print("{}", flush=True)
for line in sys.stdin:
    try: act(json.loads(line)); time.sleep(.3); print("{}", flush=True)
    except Exception as error: print(json.dumps({"error": f"{type(error).__name__}: {error}"}), flush=True)
`;

/** Nothing is typed into a locked screen: there every made-up word counts as a wrong password of the account. */
export async function openScreen(run = exec) {
  const { stdout } = await run("loginctl", ["show-seat", "seat0", "-p", "ActiveSession", "--value"]);
  const session = stdout.trim();
  const { stdout: about } = session ? await run("loginctl", ["show-session", session, "-p", "LockedHint", "-p", "Class"]) : { stdout: "" };
  if (!/^LockedHint=no$/mu.test(about) || !/^Class=user$/mu.test(about)) throw new Error("The screen is locked or nobody is signed in: nothing was typed");
}

// One keyboard and one mouse for the whole script: plugging them in again for every click cost two seconds each time.
let devices = null;

function plugIn() {
  const child = spawn("python3", ["-c", DEVICES], { stdio: ["pipe", "pipe", "pipe"] });
  const waiting = [], broken = { text: "" };
  const end = (why) => { devices = null; for (const { reject } of waiting.splice(0)) reject(new Error(`The test keyboard or mouse failed: ${why}`)); };
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { error } = JSON.parse(line), { resolve, reject } = waiting.shift() || {};
    if (!waiting.length) child.unref();
    if (error) reject?.(new Error(`The test keyboard or mouse failed: ${error}`)); else resolve?.();
  });
  child.stderr.on("data", (text) => { broken.text += text; });
  child.stdin.on("error", () => {});
  child.on("error", (error) => end(error.message)).on("exit", () => end(broken.text.trim().split("\n").at(-1) || "it ended"));
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.unref?.();
  const answer = () => new Promise((resolve, reject) => {
    child.ref();
    const late = setTimeout(() => { child.kill(); }, 60_000);
    waiting.push({ resolve: () => { clearTimeout(late); resolve(); }, reject: (error) => { clearTimeout(late); reject(error); } });
  });
  const ready = answer();
  ready.catch(() => {});
  return { do: async (steps) => { await ready; child.stdin.write(`${JSON.stringify(steps)}\n`); await answer(); } };
}

export async function handle(steps) {
  await openScreen();
  await (devices ||= plugIn()).do(steps);
}

/** The first shown element of this kind; with `words`, the one that says exactly this (a file by its name),
 *  or, as { inside, text }, the one in the card or row `inside` that has this text (with `says`: and says exactly that itself). A switch whose own box is not drawn
 *  is its label: that is what a person sees and clicks. As code for a page. */
export const SHOWN = (selector, words = null) => `[...document.querySelectorAll(${JSON.stringify(selector)})].map((item) => (item.matches("input[type=checkbox], input[type=radio]") && !(item.offsetWidth && item.offsetHeight) && item.closest("label")) || item).find((item) => item.getClientRects().length${words === null ? "" : words.inside ? ` && item.closest(${JSON.stringify(words.inside)})?.textContent.includes(${JSON.stringify(words.text)})${words.says ? ` && item.textContent.trim() === ${JSON.stringify(words.says)}` : ""}` : ` && item.textContent.trim() === ${JSON.stringify(words)}`})`;
/** Where the middle of an element is on the screen (or the point `spot` = [right, down] in pixels from its corner; below zero: from the far edge; between 0 and 1: a part of its size), as {"click"} wants it, or null while it isn't shown or still moves. */
const PLACE = (selector, spot = null, words = null) => `const at = () => { const e = ${SHOWN(selector, words)}; if (!e) return null; const b = e.getBoundingClientRect(); return ${spot ? `[${[["x", "right", "width"], ["y", "bottom", "height"]].map(([near, far, size], i) => (spot[i] > 0 && spot[i] < 1 ? `b.${near} + b.${size} * ${Number(spot[i])}` : `b.${spot[i] < 0 ? far : near} + ${Number(spot[i])}`)).join(", ")}]` : "[b.x + b.width / 2, b.y + b.height / 2]"}; };
const first = at(); await new Promise((done) => setTimeout(done, 200)); const now = at();
return now && first && now[0] === first[0] && now[1] === first[1] ? { x: now[0], y: now[1], width: innerWidth, height: innerHeight, screen: [screen.width, screen.height] } : null;`;

/** Through os-cfg on this machine, for the person with this uid. */
export function handsOf(uid) {
  const cli = async (args) => JSON.parse((await exec("os-cfg", [...args, "--uid", String(uid)], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout || "null");
  return realHands({
    rpc: (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]),
    read: async (surface, code) => {
      const folder = await mkdtemp(path.join(os.tmpdir(), "appmage-hands-"));
      try {
        await writeFile(path.join(folder, "look.js"), code);
        const answer = await cli(["ui", "eval", path.join(folder, "look.js"), "--surface", surface]);
        return answer?.results ? answer.results[0]?.value ?? null : answer;
      } finally { await rm(folder, { recursive: true, force: true }); }
    },
  });
}

/** @param {{ read: (surface: string, code: string) => Promise<any>, rpc: Function }} options  read: runs code in a page and gives what it returns */
export function realHands({ read, rpc }) {
  const until = async (probe, what, ms = 15_000) => {
    for (const end = Date.now() + ms; ;) {
      const found = await probe();
      if (found) return found;
      if (Date.now() > end) throw new Error(what);
      await new Promise((done) => setTimeout(done, 200));
    }
  };
  const atBottom = async () => await read("shell:panel", `return document.querySelector("[data-panel-position]")?.dataset.panelPosition || "top";`).catch(() => "top") === "bottom";
  return {
    type: (text) => handle([{ text }]),
    key: (key) => handle([{ key }]),
    do: handle,
    /** An element of the shell's own layer above the windows, such as a question. It begins below the panel. */
    async clickOverlay(selector) { await handle([{ click: await this.placeOnOverlay(selector) }]); },
    async placeOnOverlay(selector, spot, words) {
      const at = await until(() => read("shell:system_overlay", PLACE(selector, spot, words)), `${selector} is not on the screen`);
      // What is missing in the height is the panel at the top or, in some styles, the one at the bottom; a second panel takes the other side.
      const missing = at.screen[1] - at.height, bar = missing ? await read("shell:panel", "return innerHeight;").catch(() => 0) : 0;
      const above = !(bar > 0) ? missing : await atBottom() ? Math.max(0, missing - bar) : Math.min(missing, bar);
      return [(at.x + at.screen[0] - at.width) / at.screen[0], (at.y + above) / at.screen[1]];
    },
    /** An element of the panel or the desktop: both begin in the corner of the screen, a panel at the bottom in the one below. */
    async placeAtTop(surface, selector, spot, words) {
      const at = await until(() => read(surface, PLACE(selector, spot, words)), `${selector} is not on the screen`);
      const above = surface === "shell:panel" && await atBottom() ? at.screen[1] - at.height : 0;
      return [at.x / at.screen[0], (at.y + above) / at.screen[1]];
    },
    /** The open file dialog of the system: from the root through every folder to the file, as somebody does who knows where it is. */
    async chooseFile(file) { await this.walkDialog(file.split("/").filter(Boolean)); },
    /** The same dialog where a folder is chosen: there Enter chooses, so a double click goes into a folder. */
    async chooseFolder(folder) { await this.walkDialog(folder.split("/").filter(Boolean), true); },
    /** The same dialog where it saves: through the folders, then the name. What it asks after that is the caller's. */
    async saveFile(file) {
      const parts = file.split("/").filter(Boolean), name = parts.pop(), field = ".ofm-dialog-footer input.ofm-dialog-input";
      await this.walkDialog(parts);
      await until(async () => (await read("shell:system_overlay", `return document.querySelectorAll(".ofm-dialog-crumb").length;`)) === parts.length + 1, "The file dialog did not open the folder");
      await handle([{ click: await this.placeOnOverlay(field) }, { key: "Control+a" }, { text: name }, { key: "Enter" }]);
    },
    async walkDialog(parts, choosesFolder = false) {
      const shown = () => read("shell:system_overlay", `return { folders: document.querySelectorAll(".ofm-dialog-crumb").length, chosen: document.querySelector('.ofm-browser-item[data-selected="true"] .ofm-item-name')?.textContent.trim() };`);
      await this.clickOverlay(".ofm-dialog-crumb");
      for (const [at, part] of parts.entries()) {
        await until(async () => (await shown()).folders === at + 1, `The file dialog did not open the folder before ${part}`);
        await this.clickOverlay(".ofm-dialog-search");
        await handle([{ text: part }, { wait: 0.5 }, { key: "Down" }]);
        for (let more = 0; (await shown()).chosen !== part; more++) { // other names hold these letters too
          if (more === 20) throw new Error(`${part} is not in the file dialog`);
          await handle([{ key: "Down" }]);
        }
        const goesIn = choosesFolder && at < parts.length - 1;
        await handle([goesIn ? { doubleClick: await this.placeOnOverlay('.ofm-browser-item[data-selected="true"]') } : { key: "Enter" }]);
      }
    },
    /** An element in a window: `target` is what `os-cfg ui surfaces` says of it. Then the keys, if any. */
    async click(target, selector, ...then) { await handle([{ click: await this.placeInWindow(target, selector) }, ...then]); },
    async placeInWindow(target, selector, spot, words) {
      const at = await until(() => read(target.controllerInstanceId, PLACE(selector, spot, words)), `${selector} is not in the window`);
      const { targets } = await rpc("DesktopWindowRpc.getWorkspaceState");
      const here = targets.find((item) => item.current) || targets[0];
      const window = here.windows.find((item) => item.windowInstanceId === target.windowInstanceId || String(item.title || "").includes(` | ${target.windowInstanceId} - `));
      if (!window) throw new Error("The window is not on this workspace");
      // The page fills its window up to the title bar. The Browser's own bars are a low page at the top, the site is below them.
      const side = Math.max(0, (window.width - at.width) / 2), below = window.height - at.height - side;
      const x = window.x + (window.width - at.width) / 2 + at.x, y = window.y + (below > 120 ? side : below) + at.y;
      return [x / here.logicalWidth, y / here.logicalHeight];
    },
  };
}

/** Says what a person has to do, and on a development image does it: there nobody sits in front of the test machine. Without `act` only a person can. */
export async function asPerson(text, act) {
  process.stdout.write(`HUMAN_ACTION_REQUIRED: ${text}\n`);
  if (act && await access("/usr/lib/appmage/development-mode").then(() => true, () => false)) await act();
}
