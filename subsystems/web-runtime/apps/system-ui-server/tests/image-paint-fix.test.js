// Images: one loading path for every page: a late image gets its layer and stays hidden
// from insertion (not at load), fallbacks hide once it loads, and no icon SVG uses an SVG <filter> (7dcf4b7e).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installImagePaintFix, markLoadedImage } from "../src/client/core/ImagePaintFix.js";

// A fake document: classList, attributes, a MutationObserver we can fire by hand.
function fakeImage({ complete = false, naturalWidth = 0, clientWidth = 48, src = "/i.png", decoding = null } = {}) {
  const classes = new Set();
  const attrs = new Map([["src", src]]);
  if (decoding) attrs.set("decoding", decoding);
  return {
    get decoding() { return attrs.get("decoding") || "auto"; },
    set decoding(v) { attrs.set("decoding", v); },
    tagName: "IMG", nodeType: 1, complete, naturalWidth, naturalHeight: naturalWidth, clientWidth, clientHeight: clientWidth,
    classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    decode: async () => {},
    classes,
  };
}
function fakeDocument() {
  const listeners = [];
  let observerCallback = null;
  class Observer { constructor(cb) { observerCallback = cb; } observe() {} }
  const doc = {
    documentElement: {}, defaultView: { MutationObserver: Observer },
    addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
    querySelectorAll: () => [],
  };
  return { doc, listeners, insert: (node) => observerCallback([{ type: "childList", addedNodes: [node] }]),
    changeSrc: (node) => observerCallback([{ type: "attributes", target: node }]),
    fire: (type, target) => listeners.filter((l) => l.type === type).forEach((l) => l.fn({ type, target })) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("an image not loaded when inserted gets its layer and stays hidden BEFORE first paint, not at load", async () => {
  const { doc, listeners, insert, fire } = fakeDocument();
  assert.equal(installImagePaintFix(doc), true);
  assert.equal(installImagePaintFix(doc), false, "installed once per document");
  assert.deepEqual(listeners.map((l) => [l.type, l.capture]), [["load", true], ["error", true]]);
  const img = fakeImage({ clientWidth: 72 });
  insert(img);
  // The old fix added the layer only in the load event, after a first paint without it.
  assert.ok(img.classes.has("os-img-layer"), "layer from insertion");
  assert.equal(img.getAttribute("data-os-img"), "loading");
  img.complete = true; img.naturalWidth = 32;
  fire("load", img); await tick();
  assert.equal(img.getAttribute("data-os-img"), "loaded");
  assert.ok(img.classes.has("os-img-small"), "a 32 px favicon in a 64+ px box is small");
});

test("a cached raster icon gets its layer at insertion, so a re-render never drops it", () => {
  const { doc, insert } = fakeDocument();
  installImagePaintFix(doc);
  const codex = fakeImage({ complete: true, naturalWidth: 200, clientWidth: 52, src: "/proxy?url=openai.png" });
  insert(codex);
  assert.equal(codex.getAttribute("data-os-img"), "loaded");
  assert.ok(codex.classes.has("os-img-layer"), "measured: without its own layer WebKit 2.54 drops it on repaint");
});

test("a cached image is loaded at once; a failed one is hidden; a new src starts over", async () => {
  const { doc, insert, fire, changeSrc } = fakeDocument();
  installImagePaintFix(doc);
  const cached = fakeImage({ complete: true, naturalWidth: 150, clientWidth: 72 });
  insert(cached);
  assert.equal(cached.getAttribute("data-os-img"), "loaded");
  assert.ok(!cached.classes.has("os-img-small"));
  const broken = fakeImage();
  insert(broken);
  fire("error", broken);
  assert.equal(broken.getAttribute("data-os-img"), "error");
  broken.complete = false;
  changeSrc(broken);
  assert.equal(broken.getAttribute("data-os-img"), "loading", "an onerror fallback src loads again");
  assert.equal(markLoadedImage({ tagName: "SCRIPT", classList: cached.classList }), false);
});

test("every page installs it, including the browser's new tab that skips the client, and CSS styles the states", async () => {
  const client = await readFile(new URL("../src/client/core/ApplicationClient.js", import.meta.url), "utf8");
  assert.match(client, /installImagePaintFix\(document\)/u);
  const html = await readFile(new URL("../src/client/index.html", import.meta.url), "utf8");
  const newTab = html.slice(html.indexOf('if (overlayParam === "OsBrowserNewTab")'), html.indexOf("const [{ ApplicationClient }"));
  assert.ok(newTab.length > 0, "new tab boot path found");
  assert.match(newTab, /installImagePaintFix\(document\)/u, "new tab dials draw (TASK-689)");
  const css = await readFile(new URL("../src/client/assets/framework-base.css", import.meta.url), "utf8");
  assert.match(css, /img\.os-img-layer \{ transform: translateZ\(0\); \}/u);
  assert.match(css, /img\[data-os-img="loading"\] \{ opacity: 0; \}/u);
  assert.match(css, /img\[data-os-img="error"\] \{ visibility: hidden; \}/u);
  assert.match(css, /:has\(> img\[data-os-img="loaded"\]\) > \.os-img-fallback \{ visibility: hidden; \}/u);
});

test("image-over-fallback cards mark their fallback, so it never shows through a transparent logo", async () => {
  const apps = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  for (const rel of ["media/src/client/components/radio/RadioHomeView.js", "media/src/client/components/home/MediaHomeView.js"]) {
    const src = await readFile(path.join(apps, rel), "utf8");
    assert.match(src, /media-radio-fallback-badge os-img-fallback/u, rel);
  }
  const media = await readFile(path.join(apps, "media/src/client/components/OsMediaApp.js"), "utf8");
  assert.match(media, /\.media-btn-fav \{\n\s+position: absolute;\n\s+top: 8px;\n\s+right: 8px;\n\s+z-index: 3;/u, "favourite stays above station art");
  assert.match(media, /z-index: 3; \/\* above a station's artwork/u, "Tune In stays above station art");
  assert.match(media, /\.media-radio-img\.os-img-small \{/u, "small favicons are a centred icon");
  const ac = await readFile(path.join(apps, "app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.equal((ac.match(/onerror="this\.remove\(\)" \/>`[^\n]*\n\s*<span class="os-img-fallback"/gu) || []).length, 2, "both App Center icon tiles");
});

test("no shipped icon SVG contains an SVG filter", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const offenders = [];
  async function walk(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (["node_modules", "target", ".git", "dist"].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.name.endsWith(".svg") && /icons?/iu.test(full) && /<filter\b/u.test(await readFile(full, "utf8"))) offenders.push(path.relative(root, full));
    }
  }
  await walk(root);
  // Inline SVG images built in client code (data: URLs) must not carry a filter either.
  async function walkJs(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (["node_modules", "target", ".git", "dist", "vendor", "smoke-tests", "tests"].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walkJs(full);
      else if (e.name.endsWith(".js") && full.includes(`${path.sep}client${path.sep}`)) {
        const text = await readFile(full, "utf8");
        if (/data:image\/svg\+xml[^`"']*(<filter\b|%3Cfilter\b)/iu.test(text)) offenders.push(path.relative(root, full));
      }
    }
  }
  await walkJs(path.join(root, "apps"));
  await walk(path.resolve(root, "../../mkosi.extra")).catch(() => {});
  assert.deepEqual(offenders, []);
});
