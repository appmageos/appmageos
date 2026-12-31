// Spec: project/docs/architecture/specs/picture-previews.md. The decoder runs for real. Where the test machine can't make
// the confined world, a stand-in starts ffmpeg directly for the picture tests, and the tests of the world itself are skipped;
// with APPMAGE_RELEASE_CHECKS=1 nothing is skipped and nothing stands in.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { secludedTool } from "../src/server/helpers/confined-tool.js";
import { OpenPlaces, forChild } from "../src/server/helpers/open-places.js";
import { jpegLook, makePreview, previewCommand } from "../src/server/helpers/preview-tool.js";
import { withApprovedPlaces } from "../src/server/permissions/ApprovedPlaces.js";
import osUser from "../src/server/roles/osUser.js";
import ThumbnailRpc from "../src/server/rpc/ThumbnailRpc.js";
import ThumbnailService from "../src/server/services/ThumbnailService.js";

const REQUIRED = process.env.APPMAGE_RELEASE_CHECKS === "1";
/** Whether ffmpeg starts in that world here. (On Ubuntu it doesn't: a library of it is found through /etc, which is not in there.) */
const startsInside = () => { const { command, args } = secludedTool("ffmpeg", ["-version"], {}, true); return spawnSync(command, args).status === 0; };
const takesOpenFiles = () => /--ro-bind-fd/u.test(spawnSync("bwrap", ["--help"], { encoding: "utf8" }).stdout || "");
const SECLUDED = REQUIRED || (takesOpenFiles() && startsInside());
/** Waits for what must happen, however slow the computer is; the test's own limit ends it when it never does. */
const until = async (happened) => { while (!happened()) await Bun.sleep(2); };
const direct = (command, args) => ({ command, ...forChild(args) });
const make = SECLUDED ? makePreview : (at, kind, how) => makePreview(at, kind, { ...how, confine: direct });
const log = { info() {}, warn() {}, error() {}, debug() {} };
const ff = (...args) => { const run = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { encoding: "buffer" }); expect(run.stderr.toString()).toBe(""); return run.stdout; };
let root, home, old;

beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-previews-"))); home = path.join(root, "home"); fs.mkdirSync(path.join(home, "Pictures"), { recursive: true }); old = { HOME: process.env.HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME }; process.env.HOME = home; process.env.XDG_CACHE_HOME = path.join(home, ".cache"); });
afterEach(() => { for (const [name, value] of Object.entries(old)) if (value === undefined) delete process.env[name]; else process.env[name] = value; fs.rmSync(root, { recursive: true, force: true }); });

function service(config = {}) { const made = Object.assign(new ThumbnailService({}, { make, fileSystem: async () => 0xef53, ...config })); Object.defineProperty(made, "log", { value: config.log || log }); return made; }
const at = (name) => path.join(home, "Pictures", name);
/** A picture that is red on the left and blue on the right. */
const twoColours = (name, size = "800x400", ...more) => { const [w, h] = size.split("x"); ff("-f", "lavfi", "-i", `color=red:s=${w / 2}x${h}:d=1`, "-f", "lavfi", "-i", `color=blue:s=${w / 2}x${h}:d=1`, "-filter_complex", "hstack", "-frames:v", "1", ...more, at(name)); return at(name); };
function look(webp) {
  const file = path.join(root, "look.webp"); fs.writeFileSync(file, webp);
  const [width, height] = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" }).stdout.trim().split(",").map(Number);
  const raw = ff("-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1");
  const colour = (x, y) => { const [r, , b] = raw.subarray((y * width + x) * 3); return r > 150 ? "red" : b > 150 ? "blue" : "other"; };
  return { width, height, colour };
}
/** The same JPEG as a camera held another way writes it. */
function held(file, orientation) {
  const bytes = fs.readFileSync(file), tiff = Buffer.from("4d4d002a00000008000101120003000000010000000000000000", "hex"); tiff.writeUInt16BE(orientation, 18);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]), marker = Buffer.from([0xff, 0xe1, 0, 0]); marker.writeUInt16BE(body.length + 2, 2);
  fs.writeFileSync(file, Buffer.concat([bytes.subarray(0, 2), marker, body, bytes.subarray(2)]));
  return file;
}

test("every offered kind of picture and video gets a small preview in its own shape", async () => {
  const previews = service();
  for (const name of ["a.png", "a.jpg", "a.webp", "a.gif", "a.bmp", "a.tiff"]) {
    const { picture, reason } = await previews.preview(twoColours(name));
    expect([name, reason]).toEqual([name, undefined]);
    const { width, height, colour } = look(picture);
    expect([name, width, height, colour(20, 80), colour(300, 80)]).toEqual([name, 320, 160, "red", "blue"]);
  }
  for (const name of ["a.mp4", "a.mkv", "a.avi", "a.mov"]) for (const seconds of ["0.4", "3"]) { // shorter than the place that is shown, and longer
    ff("-f", "lavfi", "-i", "color=red:s=640x360:r=10", "-t", seconds, "-c:v", "mpeg4", at(name));
    const { picture, reason } = await previews.preview(at(name));
    expect([name, seconds, reason]).toEqual([name, seconds, undefined]);
    expect(look(picture)).toMatchObject({ width: 320, height: 180 });
  }
  expect(look((await previews.preview(twoColours("small.png", "40x20"))).picture)).toMatchObject({ width: 40, height: 20 }); // never blown up
}, 120_000);

test("a camera's JPEG is shown upright, however it was held", async () => {
  const seen = {};
  for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const file = held(twoColours(`o${orientation}.jpg`), orientation);
    expect(jpegLook(fs.readFileSync(file)).orientation).toBe(orientation);
    const { width, height, colour } = look((await service().preview(file)).picture);
    seen[orientation] = [width, height, colour(10, 10), colour(width - 10, height - 10)].join(" ");
  }
  expect(seen).toEqual({ 1: "320 160 red blue", 2: "320 160 blue red", 3: "320 160 blue red", 4: "320 160 red blue", 5: "160 320 red blue", 6: "160 320 red blue", 7: "160 320 blue red", 8: "160 320 blue red" });
  for (const broken of ["", "ffd8", "ffd8ffe1ffff457869660000", "ffd8ffe100104578696600004d4d002affffffff"]) expect(jpegLook(Buffer.from(broken, "hex"))).toEqual({ orientation: 1, lowres: 0 });
  // A large one is decoded smaller, never below twice the preview.
  for (const [size, lowres] of [["1200x600", 0], ["1280x640", 1], ["4032x3024", 2], ["6000x400", 3]]) {
    expect([size, jpegLook(fs.readFileSync(twoColours("large.jpg", size))).lowres]).toEqual([size, lowres]);
    const { width, colour } = look((await service().preview(at("large.jpg"))).picture);
    expect([size, width, colour(20, 5), colour(300, 5)]).toEqual([size, 320, "red", "blue"]);
  }
}, 120_000);

test("a broken file, a list of other files and another kind under a picture's name have no preview and are tried once", async () => {
  let runs = 0;
  const previews = service({ make: (...all) => { runs += 1; return make(...all); } });
  twoColours("whole.png"); twoColours("other.jpg");
  const files = {
    "cut.png": fs.readFileSync(at("whole.png")).subarray(0, 60), "text.jpg": "no picture",
    "list.mp4": `ffconcat version 1.0\nfile '${at("whole.png")}'\n`, "stream.mkv": `#EXTM3U\n#EXTINF:1,\nfile://${at("whole.png")}\n`,
    "vector.png": "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><rect width='10' height='10'/></svg>",
  };
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(at(name), content);
    expect([name, await previews.preview(at(name))]).toEqual([name, { picture: null, reason: "unreadable" }]);
    const before = runs; await previews.preview(at(name)); expect(runs).toBe(before);
  }
  fs.writeFileSync(at("empty.png"), ""); fs.writeFileSync(at("page.svg"), files["vector.png"]);
  expect(await previews.preview(at("empty.png"))).toEqual({ picture: null, reason: "size" });
  expect(await previews.preview(at("page.svg"))).toEqual({ picture: null, reason: "kind" });
}, 60_000);

test("a private place, a link into one and a file that was not approved give nothing, cached or not", async () => {
  let runs = 0;
  const previews = service({ make: async () => { runs += 1; return { bytes: Buffer.from("p") }; } });
  fs.mkdirSync(path.join(home, ".ssh")); fs.writeFileSync(path.join(home, ".ssh/key.png"), "x"); fs.symlinkSync(path.join(home, ".ssh/key.png"), at("link.png"));
  fs.mkdirSync(path.join(home, "vault")); fs.symlinkSync(path.join(home, "vault"), path.join(home, ".gnupg")); fs.writeFileSync(path.join(home, "vault/a.png"), "x"); // the place itself is a link
  for (const file of [path.join(home, ".ssh/key.png"), at("link.png"), path.join(home, "vault/a.png")]) expect(await previews.preview(file)).toEqual({ picture: null, reason: "private" });
  expect(runs).toBe(0);
  fs.writeFileSync(at("a.png"), "x");
  expect((await previews.preview(at("a.png"))).picture.toString()).toBe("p");
  await expect(withApprovedPlaces(new Map(), () => previews.preview(at("a.png")))).rejects.toMatchObject({ code: "PLACE_NOT_APPROVED" });
  await expect(previews.preview(at("gone.png"))).rejects.toMatchObject({ code: "ENOENT" });
  if (process.getuid()) { fs.chmodSync(at("a.png"), 0); await expect(previews.preview(at("a.png"))).rejects.toMatchObject({ code: "EACCES" }); }
  // Cloud drives, network folders and opened vaults
  expect(await service({ make: () => { throw new Error("read"); }, fileSystem: async () => 0x65735546 }).preview(twoColours("b.png"))).toEqual({ picture: null, reason: "elsewhere" });
});

test("a preview is made once and kept, and a changed file gets another one, also with the same size and time", async () => {
  let runs = 0;
  const making = async () => { runs += 1; return { bytes: Buffer.from(`p${runs}`) }; };
  const previews = service({ make: making }), text = async (from = previews) => (await from.preview(at("a.png"))).picture.toString();
  fs.writeFileSync(at("a.png"), "one"); const { atime, mtime } = fs.statSync(at("a.png"));
  expect([await text(), await text(), await text(service({ make: making }))]).toEqual(["p1", "p1", "p1"]);
  fs.writeFileSync(at("a.png"), "two"); fs.utimesSync(at("a.png"), atime, mtime);
  expect(await text()).toBe("p2");
  const kept = fs.readdirSync(previews.folder, { recursive: true }).filter((name) => name.endsWith(".webp")).map((name) => path.join(previews.folder, name));
  expect(kept.length).toBe(2); expect(fs.statSync(kept[0]).mode & 0o777).toBe(0o600);
  // Outside the home folder nothing is kept.
  fs.writeFileSync(path.join(root, "stick.png"), "x"); await previews.preview(path.join(root, "stick.png"));
  expect(fs.readdirSync(previews.folder, { recursive: true }).filter((name) => name.endsWith(".webp")).length).toBe(2);
});

test("a full disk only means that previews are not kept, and it is logged once", async () => {
  const said = [], previews = service({ make: async () => ({ bytes: Buffer.from("p") }), log: { ...log, warn: (text) => said.push(text) } });
  fs.mkdirSync(path.join(home, ".cache/appmage"), { recursive: true }); fs.writeFileSync(previews.folder, "in the way");
  for (const name of ["a.png", "b.png"]) { fs.writeFileSync(at(name), "x"); expect((await previews.preview(at(name))).picture.toString()).toBe("p"); }
  expect(said).toEqual(["Previews can't be kept"]);
});

test("the cache stays under its limit: the longest unused go first", async () => {
  const previews = service({ cache: { bytes: 10 * 8192 } }), day = 86_400;
  for (let n = 0; n < 20; n += 1) { const folder = path.join(previews.folder, "aa"); fs.mkdirSync(folder, { recursive: true }); const file = path.join(folder, `${n}.webp`); fs.writeFileSync(file, Buffer.alloc(8192)); const when = Date.now() / 1000 - n * day; fs.utimesSync(file, when, when); }
  expect(await previews.clean()).toEqual({ kept: 8, removed: 12 });
  expect(fs.readdirSync(path.join(previews.folder, "aa")).map((name) => parseInt(name, 10)).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  fs.utimesSync(path.join(previews.folder, "aa/3.webp"), 0, 0);
  expect(await previews.clean()).toEqual({ kept: 7, removed: 1 });
});

test("only a few at once, the latest first, and two windows wait for one", async () => {
  const order = [], open = []; let now = 0, most = 0;
  const previews = service({ atOnce: 2, make: async (place) => { order.push(path.basename(fs.readlinkSync(place))); now += 1; most = Math.max(most, now); await new Promise((resolve) => open.push(resolve)); now -= 1; return { bytes: Buffer.from("p") }; } });
  for (const name of "abcde") fs.writeFileSync(at(`${name}.png`), "x");
  const all = [];
  for (const name of "abcde") { all.push(previews.preview(at(`${name}.png`))); await until(() => open.length + previews.waiting.length === all.length); }
  const { get } = previews.making; let joined = false;
  previews.making.get = function (key) { const known = get.call(this, key); joined ||= Boolean(known); return known; };
  all.push(previews.preview(at("a.png"))); await until(() => joined);
  for (let n = 1; n <= 5; n += 1) { await until(() => open.length); open.shift()(); await until(() => order.length === Math.min(5, n + 2)); }
  expect((await Promise.all(all)).every(({ picture }) => picture)).toBe(true);
  expect([order.join(), most]).toEqual(["a.png,b.png,e.png,d.png,c.png", 2]);
});

test("a decoder that hangs or writes without end is stopped", async () => {
  fs.writeFileSync(at("a.png"), "x");
  const places = new OpenPlaces();
  try {
    const { at: file } = await places.file(at("a.png"));
    const instead = (command, ...args) => (_command, _args, options) => spawn(command, args, options);
    expect(await makePreview(file, "picture", { confine: direct, start: instead("sleep", "30"), limits: { timeMs: 300, resultBytes: 1000 } })).toMatchObject({ reason: "time", signal: "SIGKILL" });
    expect(await makePreview(file, "picture", { confine: direct, start: instead("yes"), limits: { timeMs: 60_000, resultBytes: 100_000 } })).toMatchObject({ reason: "unreadable", detail: "the result is too large" });
    expect((await makePreview(file, "picture", { confine: () => ({ command: "/nowhere/bwrap", args: [], stdio: [] }) })).reason).toBe("unavailable");
  } finally { await places.close(); }
}, 90_000);

test("a decoder that can't start is no fault of the file, and a picture that only waited too long is soon tried again", async () => {
  fs.writeFileSync(at("a.png"), "x");
  const missing = (_command, _args, options) => spawn("sh", ["-c", "echo 'ffmpeg: error while loading shared libraries' >&2; exit 127"], options);
  expect(await makePreview("/proc/self/fd/0", "picture", { confine: () => ({ command: "ffmpeg", args: [], stdio: [] }), start: missing })).toMatchObject({ reason: "unavailable", code: 127 });
  let tries = 0;
  const previews = service({ make: async () => (++tries === 1 ? { reason: "time" } : { bytes: Buffer.from("made") }) }), now = Date.now();
  try {
    setSystemTime(now); expect(await previews.preview(at("a.png"))).toEqual({ picture: null, reason: "time" });
    setSystemTime(now + 61_000); expect(String((await previews.preview(at("a.png"))).picture)).toBe("made");
  } finally { setSystemTime(); }
});

test("the log says for each file why it has no preview, without its name, and not without end", async () => {
  const lines = [], quiet = { ...log, warn: (text, fields) => lines.push({ text, ...fields }) };
  const previews = service({ log: quiet });
  fs.writeFileSync(at("holiday.jpg"), "no picture");
  await previews.preview(at("holiday.jpg")); await previews.preview(at("holiday.jpg"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ reason: "unreadable", type: "jpg", bytes: 10, inode: String(fs.statSync(at("holiday.jpg")).ino), signal: null });
  expect(lines[0].exitCode).toBeGreaterThan(0); expect(lines[0].detail).not.toBe(""); expect(lines[0].ms).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(lines)).not.toContain("holiday"); expect(JSON.stringify(lines)).not.toContain(home);
  const slow = service({ log: quiet, make: async () => ({ reason: "time", detail: "", code: null, signal: "SIGKILL" }) });
  for (let n = 0; n < 30; n += 1) { fs.writeFileSync(at(`${n}.png`), "x"); await slow.preview(at(`${n}.png`)); }
  const times = lines.filter(({ reason }) => reason === "time");
  expect(times).toHaveLength(20); expect(times[0].signal).toBe("SIGKILL");
  const crowded = service({ log: quiet, atOnce: 1, make: (_at, _kind, { signal }) => new Promise((done) => signal.addEventListener("abort", () => done({ reason: "ended" }))) });
  const all = Array.from({ length: 259 }, (_, n) => { fs.writeFileSync(at(`busy-${n}.png`), "x"); return crowded.preview(at(`busy-${n}.png`)); });
  await until(() => lines.some(({ reason }) => reason === "busy")); // one is made and 256 wait: the next one takes a place away
  await crowded.destroy(); await Promise.all(all);
}, 60_000);

test("a picture of too many points is refused before it is decoded", async () => {
  ff("-f", "lavfi", "-i", "color=red:s=12000x9000", "-frames:v", "1", at("huge.png"));
  expect(await service().preview(at("huge.png"))).toEqual({ picture: null, reason: "unreadable" });
}, 60_000);

test("without a confined world there is no preview: ffmpeg is never started without it", async () => {
  const { command, args } = secludedTool(...previewCommand("/proc/self/fd/9", "picture"), { files: ["/proc/self/fd/9"] }, true);
  expect(command).toBe("bwrap"); expect(args).toContain("--unshare-all"); expect(args.slice(args.indexOf("--"))).toContain("/in-0");
  const started = [];
  await makePreview("/proc/self/fd/0", "picture", { start: (name) => { started.push(name); throw new Error("none"); } });
  expect(started).toEqual(["bwrap"]);
});

test.skipIf(!SECLUDED)(`in its world the decoder sees one file, no network and nowhere to write${SECLUDED ? "" : " (skipped: no such world on this machine)"}`, async () => {
  fs.writeFileSync(at("a.png"), "one file"); fs.writeFileSync(at("b.png"), "another");
  const places = new OpenPlaces();
  try {
    const { at: file } = await places.file(at("a.png"));
    const see = (script) => { const tool = secludedTool("sh", ["-c", script, "sh", file], { files: [file] }, true); return spawnSync(tool.command, tool.args, { stdio: ["ignore", "pipe", "pipe", ...tool.stdio], encoding: "utf8" }); };
    expect(see('cat "$1"').stdout).toBe("one file");
    expect(see(`cat ${at("b.png")}`).status).not.toBe(0);
    expect(see('echo x >> "$1"').status).not.toBe(0);
    expect(see("ls /proc/self /home /etc /run 2>/dev/null").stdout).toBe("");
    expect(see("exec 3<>/dev/tcp/127.0.0.1/22").status).not.toBe(0);
  } finally { await places.close(); }
  expect(fs.readFileSync(at("a.png"), "utf8")).toBe("one file");
});

test("the method answers with a data address, or with the reason", async () => {
  expect(osUser.permissions.rpc).toContain("ThumbnailRpc.*");
  const rpc = Object.assign(Object.create(ThumbnailRpc.prototype), { appServer: { getService: async () => service() } });
  expect((await rpc.get({ filePath: twoColours("a.jpg") })).picture).toMatch(/^data:image\/webp;base64,UklGR/u);
  expect(await rpc.get({ filePath: at("a.txt") })).toEqual({ picture: null, reason: "kind" });
}, 30_000);

test("a good picture that failed once is left alone for a while, then tried again", async () => {
  twoColours("busy.png");
  let tries = 0;
  const previews = service({ make: async () => (++tries === 1 ? { reason: "unreadable" } : { bytes: Buffer.from("made") }), cache: { againMs: 60_000 } }), now = Date.now();
  try {
    setSystemTime(now);
    for (let n = 0; n < 2; n += 1) expect(await previews.preview(at("busy.png"))).toEqual({ picture: null, reason: "unreadable" });
    expect(tries).toBe(1);
    setSystemTime(now + 61_000);
    expect(String((await previews.preview(at("busy.png"))).picture)).toBe("made");
  } finally { setSystemTime(); }
});
