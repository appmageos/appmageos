// Subtitles (docs/usage.md, "Subtitles" T1 to T4).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MediaPlaybackState } from "../src/client/MediaPlaybackState.js";
import { MediaSubtitleManager } from "../src/client/MediaTrackManager.js";
import { MediaShortcutManager } from "../src/client/MediaShortcutManager.js";
import { VideoMediaBackend } from "../src/client/VideoMediaBackend.js";
import { SubtitleMenu, subtitleName, subtitleNames } from "../src/client/components/video/SubtitleMenu.js";
import { decodeSubtitle, readSubtitle, subtitlesBeside, toWebVtt } from "../src/server/services/media/MediaSubtitles.js";

const SRT = "1\r\n0:00:01,5 --> 00:00:02,250\r\n<font color=\"red\">Grüße</font> <i>you</i>\r\nsecond line\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\n{\\an8}Up <img src=x>\r\n";

test("T1: the files of a film are found, with their language; those of another film are not", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "media-subs-"));
  try {
    for (const name of ["film.mkv", "film.srt", "film.en.srt", "film.pt_BR.forced.vtt", "film.Commentary.srt", "film 2.srt", "film.txt", "other.srt"]) await fs.writeFile(path.join(dir, name), "x");
    assert.deepEqual((await subtitlesBeside(path.join(dir, "film.mkv"))).map((file) => [path.basename(file.path), file.language, file.label]), [
      ["film.Commentary.srt", "", "Commentary"], ["film.en.srt", "en", ""], ["film.pt_BR.forced.vtt", "pt-br", "forced"], ["film.srt", "", ""]]);
    assert.deepEqual(await subtitlesBeside("/nowhere/film.mkv"), []);
    await assert.rejects(readSubtitle(path.join(dir, "film.txt")));
    await assert.rejects(readSubtitle(path.join(dir, "film.srt")), /no subtitles/u);
    await fs.writeFile(path.join(dir, "film.srt"), SRT);
    assert.match(await readSubtitle(path.join(dir, "film.srt")), /^WEBVTT\n/u);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("T3: SubRip becomes WebVTT, in the usual encodings", () => {
  assert.equal(toWebVtt(SRT), "WEBVTT\n\n00:00:01.500 --> 00:00:02.250\nGrüße <i>you</i>\nsecond line\n\n00:00:03.000 --> 00:00:04.000\nUp\n");
  assert.equal(toWebVtt("\uFEFFWEBVTT\r\n\r\n00:01.000 --> 00:02.000\r\nHi"), "WEBVTT\n\n00:01.000 --> 00:02.000\nHi");
  assert.throws(() => toWebVtt("hello"));
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Grüße", "utf16le")]);
  assert.deepEqual([Buffer.from("Grüße"), utf16, Buffer.from("Grüße", "latin1")].map((bytes) => decodeSubtitle(bytes).replace("\uFEFF", "")), ["Grüße", "Grüße", "Grüße"]);
});

function player({ files = [], read = async () => ({ vtt: "WEBVTT" }) } = {}) {
  const shown = [], added = [];
  const backend = { clearSubtitles() { added.length = 0; }, hasSubtitleFile: (id) => added.includes(id), addSubtitleFile: ({ id }) => added.push(id), showSubtitles: (id) => shown.push(id) };
  const state = new MediaPlaybackState();
  const manager = new MediaSubtitleManager(state, backend, { rpc: async (method, input) => (method === "MediaRpc.listSubtitles" ? files : read(input)) });
  const open = async (sourceUri) => { const track = { kind: "video", sourceUri }; state.setTrack(track); await manager.open(track); await new Promise((done) => setTimeout(done, 1)); };
  return { state, manager, open, shown, added };
}

test("T1, T2: off until one is chosen; the next film goes on in the same language", async () => {
  const { state, manager, open, shown, added } = player({ files: [{ path: "/f/film.en.srt", language: "en", label: "" }, { path: "/f/film.de.srt", language: "de", label: "" }] });
  await open("/f/film.mkv");
  assert.deepEqual([state.subtitleTracks.map((track) => track.id), state.activeSubtitleTrack, "path" in state.subtitleTracks[0]], [["file-0", "file-1"], null, false]);
  manager.found([{ id: "in-0", language: "fr", label: "", kind: "subtitles" }]);
  await manager.selectSubtitleTrack("file-1");
  assert.deepEqual([state.activeSubtitleTrack, added, shown.at(-1)], ["file-1", ["file-1"], "file-1"]);
  await manager.toggle();
  assert.equal(state.activeSubtitleTrack, null);
  await manager.toggle();
  assert.equal(state.activeSubtitleTrack, "file-1", "on again shows the same one");
  await open("/f/film 2.mkv");
  assert.equal(state.activeSubtitleTrack, "file-1", "German again");
  await manager.selectSubtitleTrack(null);
  await open("/f/film 3.mkv");
  assert.equal(state.activeSubtitleTrack, null, "switched off stays off");
});

test("T3: a file that cannot be read changes nothing; one from another place is shown", async () => {
  const { state, manager, open } = player({ files: [{ path: "/f/film.en.srt", language: "en", label: "" }], read: async ({ uri }) => { if (uri.includes("bad")) throw new Error("no subtitles"); return { vtt: "WEBVTT" }; } });
  await open("/f/film.mkv");
  await manager.selectSubtitleTrack("file-0");
  await assert.rejects(manager.addFile("/d/bad.srt"));
  assert.deepEqual([state.activeSubtitleTrack, state.subtitleTracks.length], ["file-0", 1]);
  await manager.addFile("/d/good.srt");
  assert.deepEqual([state.activeSubtitleTrack, state.subtitleTracks[1].label], ["file-1", "good.srt"]);
});

test("the player shows one track at a time, also when the film's own ones come later", () => {
  const before = globalThis.document;
  const handlers = {};
  const made = [];
  const texts = [];
  texts.addEventListener = (type, handler) => { handlers[type] = handler; };
  globalThis.document = { createElement: (tag) => {
    const element = { tag, style: {}, addEventListener() {}, remove() { made.splice(made.indexOf(element), 1); texts.splice(texts.indexOf(element.track), 1); } };
    if (tag === "video") Object.assign(element, { textTracks: texts, appendChild: (child) => { made.push(child); texts.push(child.track); } });
    else element.track = { kind: "subtitles", mode: "disabled" };
    return element;
  } };
  try {
    let found = [];
    const backend = new VideoMediaBackend({ onTracksDiscovered: ({ subtitleTracks }) => { found = subtitleTracks; } });
    backend.addSubtitleFile({ id: "file-0", label: "", language: "en" }, "WEBVTT");
    backend.showSubtitles("file-0");
    const own = { kind: "subtitles", language: "fr", label: "", mode: "showing" };
    texts.push(own, { kind: "metadata", mode: "hidden" });
    handlers.addtrack({ track: own });
    assert.deepEqual(found.map((track) => [track.id, track.language]), [["in-0", "fr"]]);
    assert.deepEqual(texts.map((track) => track.mode), ["showing", "disabled", "hidden"]);
    backend.showSubtitles("in-0");
    assert.deepEqual(texts.map((track) => track.mode), ["disabled", "showing", "hidden"]);
    // WebKit's own choice after a <track> was added turns the chosen one off; what a person switched off stays off.
    backend.showSubtitles("file-0");
    for (const track of texts) track.mode = "disabled";
    handlers.change?.();
    assert.deepEqual(texts.map((track) => track.mode).slice(0, 2), ["showing", "disabled"]);
    backend.showSubtitles(null);
    handlers.change?.();
    assert.deepEqual(texts.map((track) => track.mode).slice(0, 2), ["disabled", "disabled"]);
    texts[1].mode = "showing"; // WebKit turned one on by itself
    handlers.change();
    assert.deepEqual(texts.map((track) => track.mode).slice(0, 2), ["disabled", "disabled"]);
    backend.clearSubtitles();
    assert.equal(made.length, 0);
  } finally { globalThis.document = before; }
});

test("T1: two subtitles in one language have different names, and the text stands above the controls", async () => {
  const beside = (name) => ({ language: "en", label: "", file: name });
  assert.deepEqual(subtitleNames([beside("film.en.srt"), { language: "en" }, { language: "de" }], "en"), ["English (film.en.srt)", "English", "German"]);
  assert.deepEqual(subtitleNames([{ language: "en" }, { language: "en" }], "en"), ["English", "English 2"]);
  assert.deepEqual(subtitleNames([beside("film.en.srt")], "en"), ["English"]);
  const styles = await fs.readFile(new URL("../src/client/components/OsMediaApp.js", import.meta.url), "utf8");
  assert.match(styles, /:has\(\.media-video-overlay\.visible\)[^{]*::-webkit-media-text-track-container \{ transform: translateY\(-/u);
});

test("the menu names each track, and C is the key", () => {
  assert.deepEqual([[{ language: "de" }, 0], [{ language: "de", label: "forced" }, 0], [{ language: "de", label: "German" }, 0], [{ label: "Commentary" }, 0], [{}, 1]].map(([track, index]) => subtitleName(track, index, "en")).slice(0, 4), ["German", "German (forced)", "German", "Commentary"]);
  const menu = new SubtitleMenu({ playback: { state: { subtitleTracks: [{ id: "file-0", label: "<b>x" }], activeSubtitleTrack: "file-0" } } });
  menu.menu = {};
  menu.draw();
  assert.match(menu.menu.innerHTML, /aria-checked="true" data-track="file-0".*&lt;b&gt;x/u);
  assert.match(menu.menu.innerHTML, /aria-checked="false" data-track=""/u);
  let pressed = 0;
  const keys = new MediaShortcutManager({ execute: async () => {} }, null, { toggleSubtitles: () => { pressed += 1; } });
  keys._onKeyDown({ code: "KeyC", target: {}, preventDefault() {} });
  keys._onKeyDown({ code: "KeyC", ctrlKey: true, target: {}, preventDefault() {} });
  assert.equal(pressed, 1);
});
