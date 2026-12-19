// Spec: docs/usage.md "Untrusted text and pictures" S4 — a file name is never shell text.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MediaLibraryService } from "../src/server/services/media/MediaLibraryService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

test("S4: reading metadata and thumbnails never runs a command hidden in a file name", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "media-names-"));
  const marker = path.join(tmp, "PWNED");
  const previousHome = process.env.HOME;
  process.env.HOME = tmp; // thumbnails go under a scratch cache
  try {
    const names = ["$(cd;touch PWNED).mp3", "`cd;touch PWNED`.mp4", "a\";cd;touch PWNED;\".mp3"];
    const library = new MediaLibraryService({ log: quiet }, {});
    for (const name of names) {
      const file = path.join(tmp, name);
      await fs.writeFile(file, "not media");
      const meta = await library._extractMetadata(file, name.endsWith(".mp4") ? "video" : "audio");
      assert.ok(meta && typeof meta.title === "string", name);
    }
    await assert.rejects(fs.stat(marker), { code: "ENOENT" }, "no command ran");
  } finally {
    process.env.HOME = previousHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Ogg tags on the audio stream become the title, artist and album", async t => {
  const { execFileSync } = await import("node:child_process");
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { t.skip("ffmpeg not installed"); return; }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "media-ogg-"));
  try {
    const file = path.join(tmp, "tone.ogg");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=1", "-metadata", "title=<b>Real Title</b>",
      "-metadata", "artist=Real Artist", "-metadata", "album=Real Album", file]);
    const meta = await new MediaLibraryService({ log: quiet }, {})._extractMetadata(file, "audio");
    assert.equal(meta.title, "<b>Real Title</b>", "stored as given; the views escape it (S1)");
    assert.equal(meta.artist, "Real Artist");
    assert.equal(meta.album, "Real Album");
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});
