// A second monitor was black: the shell had one background window, on one monitor. Every other monitor now
// has a native window showing a picture this page draws at that monitor's own size.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { wallpaperBackground } from "../src/client/DesktopWallpaperBackground.js";
import { OutputBackdrops, devicePixels, pictureRects } from "../src/client/OutputBackdrops.js";

const read = (file) => fs.readFileSync(new URL(file, import.meta.url), "utf8");
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the picture is placed as the desktop places it, at the monitor's own size", () => {
  const screen = devicePixels({ width: 1366, height: 768, scale: 1 });
  assert.deepEqual(devicePixels({ width: 1536, height: 864, scale: 1.25 }), { width: 1920, height: 1080 });
  const picture = { width: 1000, height: 1000 };
  assert.deepEqual(pictureRects("cover", picture, screen), [{ x: 0, y: -299, width: 1366, height: 1366 }]);
  assert.deepEqual(pictureRects("cover-top", picture, screen), [{ x: 0, y: 0, width: 1366, height: 1366 }]);
  assert.deepEqual(pictureRects("cover-bottom", picture, screen), [{ x: 0, y: -598, width: 1366, height: 1366 }]);
  const upright = { width: 1000, height: 2000 };
  assert.deepEqual(pictureRects("cover-left", picture, upright), [{ x: 0, y: 0, width: 2000, height: 2000 }]);
  assert.deepEqual(pictureRects("cover-right", picture, upright), [{ x: -1000, y: 0, width: 2000, height: 2000 }]);
  assert.deepEqual(["cover", "cover-top", "cover-right", "cover-x"].map((layout) => wallpaperBackground("/a.jpg", layout)), ["url('/a.jpg') center/cover no-repeat", "url('/a.jpg') top/cover no-repeat", "url('/a.jpg') right/cover no-repeat", ""]);
  assert.deepEqual(pictureRects("contain", picture, screen), [{ x: 299, y: 0, width: 768, height: 768 }]);
  assert.deepEqual(pictureRects("stretch", picture, screen), [{ x: 0, y: 0, width: 1366, height: 768 }]);
  assert.deepEqual(pictureRects("center", { width: 100, height: 100 }, screen, 2), [{ x: 583, y: 284, width: 200, height: 200 }]);
  assert.equal(pictureRects("tile", { width: 683, height: 384 }, screen).length, 4);
  assert.deepEqual(pictureRects("cover", { width: 0, height: 0 }, screen), []);
});

function page() {
  const posts = [], sizes = [], sources = [], listeners = {};
  globalThis.window = {
    Logger: class { warn() {} info() {} }, matchMedia: () => ({ matches: false }), __appmageOutputs: [],
    addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: (type) => { delete listeners[type]; },
    webkit: { messageHandlers: { backdrops: { postMessage: (text) => posts.push(JSON.parse(text)) } } },
  };
  globalThis.Image = class { naturalWidth = 1920; naturalHeight = 1080; set src(value) { sources.push(value); } async decode() {} };
  globalThis.FileReader = class { readAsDataURL(blob) { this.result = `data:image/jpeg;base64,${blob}`; setTimeout(() => this.onload(), 0); } };
  globalThis.document = {
    documentElement: { dataset: {} },
    createElement: () => ({ getContext: () => ({ fillRect() {}, drawImage() {} }), toBlob(done) { sizes.push([this.width, this.height]); done("abc"); } }),
  };
  const plug = (outputs) => { window.__appmageOutputs = outputs; listeners["appmage-outputs"]?.(); return tick(); };
  return { posts, sizes, sources, plug };
}

const laptop = { name: "eDP-1", width: 1920, height: 1080, scale: 1, main: true };
const monitor = { name: "HDMI-A-1", width: 1366, height: 768, scale: 1, main: false };

test("each other monitor gets the wallpaper, also one plugged in later, and the main one nothing", async () => {
  const p = page();
  let changes = 0;
  const backdrops = new OutputBackdrops({ onChange: () => { changes += 1; } });
  assert.deepEqual(p.posts, [{ action: "list" }], "asks which monitors there are");
  backdrops.show("url('/assets/themes/a/b.webp?v=1&w=2560') center/cover no-repeat");
  await p.plug([laptop]);
  assert.equal(p.posts.length, 1, "one monitor: nothing drawn");
  await p.plug([laptop, monitor]);
  assert.deepEqual(p.posts.at(-1), { action: "paint", output: "HDMI-A-1", picture: "abc", fadeMs: 0 });
  assert.deepEqual(p.sizes, [[1366, 768]]);
  assert.equal(p.sources[0], "/assets/themes/a/b.webp?v=1&w=1920", "asked for at that monitor's size");
  assert.equal(changes, 2);
  backdrops.show("linear-gradient(red, blue)");
  await tick();
  assert.deepEqual([p.posts.at(-1).css, p.posts.at(-1).fadeMs > 0], ["linear-gradient(red, blue)", true], "a change fades");
  backdrops.destroy();
});

test("the newest wallpaper wins over one still being drawn", async () => {
  const p = page();
  const backdrops = new OutputBackdrops();
  await p.plug([laptop, monitor]);
  backdrops.show("url('/a.jpg') center/cover no-repeat");
  backdrops.show("#112233");
  await tick();
  assert.deepEqual(p.posts.filter((m) => m.action === "paint").map((m) => m.css), ["#112233"]);
  backdrops.destroy();
});

test("the desktop, the sign-in screen and the lock screen all use it, in the page and in the shell", () => {
  for (const file of ["desktop/OsDesktopRoot.js", "login/OsLoginShell.js", "lock/OsLockScreen.js"]) {
    assert.match(read(`../src/client/components/${file}`), /new OutputBackdrops\(/u, file);
  }
  for (const file of ["desktop.rs", "login.rs", "lock.rs"]) {
    assert.match(read(`../../../shell/src/${file}`), /outputs::Outputs::install\(/u, file);
  }
  assert.doesNotMatch(read("../../../shell/src/outputs.rs"), /WebView::(new|builder)/u, "no second web page per monitor");
});
