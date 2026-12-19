// 2026-12-10 showcase b1 and s04b, on camera: the wallpaper change was answered "...previously
// /home/<user>/Pictures/Showcase/appmage-night-silk.jpg", the username and the whole path read out.
// A wallpaper change hands the Assistant picture names, not paths, and every shown reply has the home
// folder as ~ (never /home/<user>).
import { test } from "node:test";
import assert from "node:assert/strict";
import WallpaperService from "../src/server/services/WallpaperService.js";
import { pictureName } from "../src/server/helpers/WallpaperLibrary.js";
import { shortHomePaths } from "../src/server/ai/tools/PlainReply.js";

const user = { username: "u", home: "/home/u" };
function service(initial) {
  const store = { "wallpaper-state": structuredClone(initial) };
  const appServer = {
    io: { emit: () => {} },
    getService: async (name) => name === "OSConfigurationService" ? {
      getSettings: async (key) => structuredClone(store[key] || {}),
      saveSettings: async (key, value) => { store[key] = structuredClone(value); },
    } : null,
  };
  const svc = new WallpaperService(appServer, {});
  svc.getWallpapers = async () => ({ desktop: store["wallpaper-state"].resolved });
  svc.setupTimerForTarget = async () => {};
  return { svc, store };
}

test("a picture is named by its file name, never its folder", () => {
  assert.equal(pictureName("/home/u/Pictures/Showcase/appmage-night-silk.jpg"), "appmage night silk");
  assert.equal(pictureName("/usr/share/backgrounds/two.jpg"), "two");
  assert.equal(pictureName("https://w.example/full/abc.jpg"), "https://w.example/full/abc.jpg");
  assert.equal(pictureName(null), null);
});

test("a wallpaper change names the new and the previous picture, with no home path", async () => {
  const { svc, store } = service({ config: { type: "dynamic", value: "/home/u/Pictures/Showcase/appmage-night-silk.jpg", dynamicConfig: { source: "folder", folderPath: "/home/u/Pictures/Showcase" } },
    picture: "/home/u/Pictures/Showcase/appmage-night-silk.jpg", resolved: "/assets/current-desktop-wallpaper.jpg" });
  svc.pickRandomFromFolder = async () => "/home/u/Pictures/Showcase/bright-poppy.jpg";
  svc.cachePicture = async () => true;
  const result = await svc.changeDesktopNow(user);
  assert.equal(result.changed, true);
  assert.equal(result.picture, "bright poppy");
  assert.equal(result.previous, "appmage night silk");
  assert.doesNotMatch(JSON.stringify(result), /\/home\//u);
  assert.equal(store["wallpaper-state"].picture, "/home/u/Pictures/Showcase/bright-poppy.jpg", "the state keeps the real path");
});

test("a shown reply has the home folder as ~, code blocks left alone", () => {
  assert.equal(shortHomePaths("Changed it (previously /home/alex/Pictures/Showcase/appmage-night-silk.jpg)."),
    "Changed it (previously ~/Pictures/Showcase/appmage-night-silk.jpg).");
  assert.equal(shortHomePaths("Saved to /var/home/ann/Documents/a.md and /home/ann."), "Saved to ~/Documents/a.md and ~.");
  assert.equal(shortHomePaths("The system folder /usr/share/backgrounds is unchanged."), "The system folder /usr/share/backgrounds is unchanged.");
  const fenced = "Run:\n```\nls /home/ann/Pictures\n```\nin /home/ann/x.";
  assert.equal(shortHomePaths(fenced), "Run:\n```\nls /home/ann/Pictures\n```\nin ~/x.");
});

test("every final reply goes through the home-path guard", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/server/ai/tools/AgentToolLoop.js", import.meta.url), "utf8");
  assert.match(src, /content: shortHomePaths\(assistantMessage\.content\)/u);
});
