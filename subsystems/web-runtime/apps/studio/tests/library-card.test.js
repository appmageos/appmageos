// Studio's Home shows each video with a poster, its length and its last render (UI spec §2.1), and New video
// makes a document id from its title.
import { describe, test, expect } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { libraryCard, firstScenePicture } from "../src/server/services/StudioLibraryCard.js";
import { projectIdFor } from "../src/client/components/NewVideoDialog.js";
import { formatLength } from "../src/client/format-length.js";

async function doc() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "studio-card-"));
  await mkdir(path.join(dir, "renders"), { recursive: true });
  await mkdir(path.join(dir, "media"), { recursive: true });
  return dir;
}

/** A stand-in ffmpeg: writes the output file (its last argument) and records the call. */
function fakeRun(calls) {
  return async (program, args) => { calls.push(args); await writeFile(args[args.length - 1], "jpeg"); return { code: 0, stdout: "", stderr: "" }; };
}

describe("Home's card for a video", () => {
  test("with renders: length of the newest final render, the last render, and a poster from that render made once", async () => {
    const dir = await doc();
    try {
      await writeFile(path.join(dir, "renders", "a.mp4"), "v");
      await writeFile(path.join(dir, "renders", "b.mp4"), "v");
      await writeFile(path.join(dir, "renders", "a.json"), JSON.stringify({ key: "a", file: "renders/a.mp4", renderedAt: "2026-12-01T10:00:00Z", duration: 47, format: { id: "wide" } }));
      await writeFile(path.join(dir, "renders", "b.json"), JSON.stringify({ key: "b", file: "renders/b.mp4", renderedAt: "2026-12-02T10:00:00Z", duration: 46, draft: true, format: { id: "wide" } }));
      await writeFile(path.join(dir, "renders", "gone.json"), JSON.stringify({ key: "gone", file: "renders/gone.mp4", renderedAt: "2026-12-03T10:00:00Z", duration: 9 }));
      const calls = [];
      const card = await libraryCard(dir, { run: fakeRun(calls) });
      expect(card.renders).toBe(2);
      expect(card.duration).toBe(47);
      expect(card.lastRender).toMatchObject({ key: "b", draft: true, duration: 46 });
      expect(card.poster).toBe(path.join(dir, "renders", "frames", "poster.jpg"));
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain(path.join(dir, "renders", "a.mp4"));
      await libraryCard(dir, { run: fakeRun(calls) });
      expect(calls).toHaveLength(1); // kept, not made again
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("before any render: the first scene's picture (the earliest clip showing an image or video); nothing to show gives null", async () => {
    const dir = await doc();
    try {
      await writeFile(path.join(dir, "media", "sea.jpg"), "img");
      await writeFile(path.join(dir, "media", "intro.mp4"), "v");
      await writeFile(path.join(dir, "assets.json"), JSON.stringify({ assets: [
        { id: "music", kind: "audio", media: "media/m.mp3" }, { id: "sea", kind: "image", media: "media/sea.jpg" }, { id: "intro", kind: "video", media: "media/intro.mp4" }] }));
      await writeFile(path.join(dir, "timeline.json"), JSON.stringify({ tracks: [
        { clips: [{ id: "bed", asset: "music", at: 0 }] }, { clips: [{ id: "s", asset: "sea", at: 4 }, { id: "i", asset: "intro", at: 1, in: 2.5 }] }] }));
      expect(await firstScenePicture(dir)).toEqual({ kind: "video", path: path.join(dir, "media", "intro.mp4"), at: 2.5 });
      const calls = [];
      const card = await libraryCard(dir, { run: fakeRun(calls) });
      expect(card).toMatchObject({ renders: 0, duration: null, lastRender: null });
      expect(card.poster).toBe(path.join(dir, "renders", "frames", "poster.jpg"));
      expect(calls[0]).toContain("2.500");
      await writeFile(path.join(dir, "timeline.json"), JSON.stringify({ tracks: [] }));
      await rm(path.join(dir, "renders", "frames"), { recursive: true, force: true });
      expect((await libraryCard(dir, { run: fakeRun([]) })).poster).toBe(null);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a poster ffmpeg cannot make is null, not an error", async () => {
    const dir = await doc();
    try {
      await writeFile(path.join(dir, "renders", "a.mp4"), "v");
      await writeFile(path.join(dir, "renders", "a.json"), JSON.stringify({ key: "a", file: "renders/a.mp4", renderedAt: "2026-12-01T10:00:00Z", duration: 10 }));
      const card = await libraryCard(dir, { run: async () => ({ code: 1, stdout: "", stderr: "bad" }) });
      expect(card.poster).toBe(null);
      expect(card.duration).toBe(10);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("New video", () => {
  test("an id from the title: lowercase letters, digits and dashes, never one already taken", () => {
    expect(projectIdFor("Weekend by the Sea!")).toBe("weekend-by-the-sea");
    expect(projectIdFor("Café Déjà vu")).toBe("cafe-deja-vu");
    expect(projectIdFor("தமிழ்")).toBe("video");
    expect(projectIdFor("Launch", new Set(["launch", "launch-2"]))).toBe("launch-3");
    expect(projectIdFor("x".repeat(100))).toHaveLength(56);
  });

  test("lengths read as m:ss, or h:mm:ss past an hour", () => {
    expect([formatLength(47), formatLength(240), formatLength(3725.4), formatLength(null)]).toEqual(["0:47", "4:00", "1:02:05", "0:00"]);
  });
});
