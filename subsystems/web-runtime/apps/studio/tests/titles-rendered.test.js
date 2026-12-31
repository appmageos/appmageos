// The words a person adds are in the finished file: absent before their time, readable and in their place during it,
// gone after it. Every kind of title Studio offers, added with the command its button runs, rendered for real.
//
// Titles are drawn by WebKitGTK on a private wayfire display, so this needs both. Where one is missing it is skipped
// and says so; a machine with the OS's own packages (or a container of them) runs it.
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { studioWindow } from "./fixtures/studio-window.js";
import { TITLE_KINDS, titleParams } from "../src/client/tabs/titles.js";

const MISSING = [
  ["ffmpeg", () => spawnSync("ffmpeg", ["-version"]).status === 0],
  ["wayfire", () => spawnSync("wayfire", ["--version"]).status === 0],
  ["WebKitGTK 6 for Python", () => spawnSync("python3", ["-c", 'import gi; gi.require_version("WebKit", "6.0"); from gi.repository import WebKit']).status === 0],
].filter(([, there]) => !there()).map(([name]) => name);
const W = 640, H = 360, BACK = "0x203040";
const TEXT = { title: "OUR TRIP", card: "PART ONE", name: "Beach", caption: "We went to the sea", end: "GOODBYE" };

let w, file;
/** The picture at `t`, and what in it is not the plain background: how many pixels, and the box they fill (0..1). */
function ink(t) {
  const px = spawnSync("ffmpeg", ["-v", "error", "-ss", t.toFixed(3), "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 26 }).stdout;
  expect(px.length).toBe(W * H * 3);
  let count = 0, light = 0, x0 = W, x1 = 0, y0 = H, y1 = 0;
  for (let i = 0; i < px.length; i += 3) {
    if (Math.abs(px[i] - 0x20) + Math.abs(px[i + 1] - 0x30) + Math.abs(px[i + 2] - 0x40) < 60) continue;
    const x = (i / 3) % W, y = Math.floor(i / 3 / W);
    count += 1; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    if (px[i] > 190 && px[i + 1] > 190 && px[i + 2] > 190) light += 1;
  }
  return { count, light, x: (x0 + x1) / 2 / W, y: (y0 + y1) / 2 / H, wide: Math.max(0, x1 - x0) / W };
}

describe.skipIf(MISSING.length > 0)(`titles and captions in the finished file${MISSING.length ? ` (skipped: drawing words needs ${MISSING.join(" and ")}, not on this machine)` : ""}`, () => {
  const at = {}; // kind → when it starts; each lasts 2 s, with 1 s of plain picture around it
  beforeAll(async () => {
    w = await studioWindow();
    const picture = path.join(w.home, "plain.png");
    spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=${BACK}:s=${W}x${H}`, "-frames:v", "1", picture]);
    await w.service.projectCreate({ id: "words", title: "Words", kind: "video", formats: [{ id: "wide", width: W, height: H }] });
    await w.run("selectProject", { project: "words" });
    await w.run("addMedia", { files: [picture], place: true });
    await w.idle();
    await w.service.projectPatch({ project: "words", ops: [{ op: "add", path: "/presentation/tracks/0/clips/0/duration", value: 1 + 3 * TITLE_KINDS.length }] });
    await w.tab().load();
    for (const [i, kind] of TITLE_KINDS.entries()) {
      at[kind.id] = 1 + 3 * i;
      await w.run("editTimeline", { op: "insert", template: kind.template, params: titleParams(kind, { text: TEXT[kind.id] }), at: at[kind.id], duration: 2 });
    }
    const { job } = await w.run("startRender");
    await w.idle();
    const done = w.tab().jobs.find(j => j.id === job);
    expect([done.status, done.error]).toEqual(["done", null]);
    file = w.tab().pickRender().path;
  }, 900_000);
  afterAll(() => w?.close());

  for (const kind of TITLE_KINDS) test(`${kind.label}: not there before, there in its time, gone after`, () => {
    const t = at[kind.id];
    const during = ink(t + 1);
    expect(ink(t - 0.1).count).toBeLessThan(20);
    expect(during.count).toBeGreaterThan(300);
    expect(during.light).toBeGreaterThan(80); // the letters themselves, not only a plate or a background
    expect(ink(t + 2.1).count).toBeLessThan(20);
  });

  test("words that run out of the picture stop the render, and say which", async () => {
    const kind = TITLE_KINDS[0], text = "W".repeat(90);
    await w.run("editTimeline", { op: "insert", template: kind.template, params: titleParams(kind, { text }), at: 3.2, duration: 0.6 });
    const { job } = await w.run("startRender");
    await w.idle();
    const { status, error } = w.tab().jobs.find(j => j.id === job);
    expect([status, error?.details?.findings?.[0]?.code]).toEqual(["failed", "text-outside"]);
    expect(error.details.findings[0].data.text).toStartWith("WWWW");
  }, 300_000);

  test("each is where it says: over the middle, in the lower corner, at the bottom", () => {
    const [title, name, caption] = ["title", "name", "caption"].map(id => ink(at[id] + 1));
    expect(Math.abs(title.x - 0.5)).toBeLessThan(0.1);
    expect(Math.abs(title.y - 0.5)).toBeLessThan(0.2);
    expect(name.x).toBeLessThan(0.45);
    expect(name.y).toBeGreaterThan(0.6);
    expect(Math.abs(caption.x - 0.5)).toBeLessThan(0.1);
    expect(caption.y).toBeGreaterThan(0.7);
  });
});
