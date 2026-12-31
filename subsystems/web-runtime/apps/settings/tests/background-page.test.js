// Settings > Desktop Background: an own picture ends "use the style's wallpaper", one that can't be opened is said, and the styles'
// pictures that can't be read are not simply missing. Date & Time: a change that could not be checked is not "Saved".
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null } });
const { default: BackgroundPanel } = await import("../src/client/components/panels/BackgroundPanel.js");
const { default: DateTimePanel } = await import("../src/client/components/panels/DateTimePanel.js");

async function open(answers = {}) {
  const shell = countingShell({ rpc: async (method) => { const answer = { "WallpaperRpc.getWallpapers": { desktopConfig: { type: "theme", value: "" } }, "ThemeRpc.listWallpaperSets": { sets: [] }, ...answers }[method]; if (answer instanceof Error) throw answer; return structuredClone(answer ?? {}); } });
  const panel = Object.assign(new BackgroundPanel(), { shell }), container = fakeContainer();
  await panel.render(shell, container);
  return { shell, panel, mount: container.querySelector("#desktop-bg-selector-mount") };
}

test("a path typed while the style's wallpaper is used becomes the background", async () => {
  const { shell, mount } = await open();
  await mount.querySelector("#custom-image-path-desktop").fire("input", { target: { value: "~/Pictures/a.jpg" } });
  assert.deepEqual([shell.settings.desktopBackground.type, shell.settings.desktopBackground.value], ["image", "~/Pictures/a.jpg"]);
  assert.equal(mount.querySelector("#bg-follow-style-desktop").checked, false);
});

test("from a colour back to the pictures: each kind of background keeps its own, and none is sent as another", async () => {
  const { switchBackground } = await import("../src/client/components/panels/helpers/BackgroundSelector.js");
  const go = (config, ...types) => { const kept = {}; return types.map((type) => { switchBackground(config, type, kept, "/style.jpg"); return [config.type, config.value]; }); };
  // Stored as a colour, as after opening Settings again.
  assert.deepEqual(go({ type: "color", value: "#2d3250" }, "image", "color"), [["image", "/style.jpg"], ["color", "#2d3250"]]);
  assert.deepEqual(go({ type: "image", value: "/mine.png" }, "color", "gradient", "image").map(([type, value]) => [type, value.slice(0, 9)]), [["color", "#1e1e2e"], ["gradient", "linear-gr"], ["image", "/mine.png"]]);
  assert.deepEqual(go({ type: "theme", value: "dawn" }, "image", "dynamic", "image"), [["theme", "dawn"], ["dynamic", "dawn"], ["theme", "dawn"]]);
  const kept = {}, config = { type: "theme", value: "dawn" }; switchBackground(config, "color", kept, "/style.jpg");
  Object.assign(config, { type: "image", value: "/mine.png" }); for (const type of ["color", "image"]) switchBackground(config, type, kept, "/style.jpg");
  assert.deepEqual(config, { type: "image", value: "/mine.png" });
  assert.deepEqual(go({ type: "dynamic", value: "#2d3250" }, "image"), [["image", "/style.jpg"]]);
  assert.deepEqual(go({ type: "image", value: "" }, "image"), [["image", "/style.jpg"]]);
});

test("a picture that can't be opened is said in the person's words", async () => {
  const { shell, panel } = await open({ "WallpaperRpc.saveBackgroundSettings": Object.assign(new Error("ENOENT raw"), { code: "WALLPAPER_UNREADABLE" }) });
  await assert.rejects(panel.save(shell), { message: "This picture could not be opened. Check where it is." });
});

test("the styles' pictures that can't be read are not left out silently, and colours can be reached with the keyboard", async () => {
  await assert.rejects(open({ "ThemeRpc.listWallpaperSets": new Error("down") }), /down/u);
  const { mount } = await open();
  assert.match(mount.innerHTML, /<button type="button" class="preset-item preset-color/u);
  assert.match(mount.innerHTML, /<button type="button" class="preset-item preset-gradient/u);
});

test("a time zone that could not be read back is not reported as saved", async () => {
  const shell = countingShell({ settings: { timezone: "Asia/Tokyo" }, rpc: async (method) => { if (method === "OSConfigurationRpc.getSettings") throw new Error("down"); return {}; } });
  await assert.rejects(Object.assign(new DateTimePanel(), { shell }).save(shell), /could not be checked after saving/u);
});
