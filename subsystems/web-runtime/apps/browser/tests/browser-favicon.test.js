import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { BrowserFaviconCache } from "../src/client/BrowserFaviconCache.js";

// WebKit gives no favicon for SVG-only sites; the Browser reads the page's
// declared icons in its private world, rasterises one and caches it per origin.
const pageScript = readFileSync(new URL("../src/client/BrowserPageFavicon.js", import.meta.url), "utf8");
const probe = new Function(`${pageScript}\nreturn appmagePageFavicon;`)();
const png = name => `data:image/png;base64,${Buffer.from(name).toString("base64")}`;

/** A page with the given `<link>` attributes; `served` maps an href to whether the image loads. */
function page(links, { href = "https://site.example/a/", served = {}, taintedOrigins = [] } = {}) {
  const requested = [];
  const nodes = links.map(attrs => ({ getAttribute: name => attrs[name] ?? null }));
  const doc = {
    baseURI: href,
    querySelectorAll: selector => (assert.equal(selector, "link[rel][href]"), nodes),
    createElement(tag) {
      if (tag === "img") {
        const img = { naturalWidth: 0, naturalHeight: 0 };
        Object.defineProperty(img, "src", { set(value) {
          if (!value) return;
          requested.push({ src: value, crossOrigin: img.crossOrigin ?? null });
          img.current = value;
          const outcome = served[value];
          if (outcome === "hang") return;
          queueMicrotask(() => (outcome ? img.onload?.() : img.onerror?.()));
        }, get() { return img.current || ""; } });
        return img;
      }
      assert.equal(tag, "canvas");
      let drawn = null;
      return {
        getContext: () => ({ drawImage(img) { drawn = img.current; } }),
        toDataURL(type) {
          assert.equal(type, "image/png");
          if (taintedOrigins.some(origin => drawn.startsWith(origin))) throw new Error("SecurityError: tainted canvas");
          return png(drawn);
        },
      };
    },
  };
  const win = { location: { href }, setTimeout, clearTimeout };
  return { doc, win, requested };
}

test("prefers a declared raster icon over SVG and returns a PNG data URL", async () => {
  const { doc, win, requested } = page([
    { rel: "icon", type: "image/svg+xml", href: "/icon.svg" },
    { rel: "icon", type: "image/png", sizes: "16x16", href: "/16.png" },
    { rel: "icon", type: "image/png", sizes: "32x32", href: "/32.png" },
    { rel: "stylesheet", href: "/site.css" },
  ], { served: { "https://site.example/32.png": true, "https://site.example/icon.svg": true } });
  const result = await probe(doc, win);
  assert.equal(result.faviconUrl, png("https://site.example/32.png"));
  assert.equal(result.svg, false);
  assert.deepEqual(requested.map(r => r.src), ["https://site.example/32.png"]);
});

test("an SVG-only site gets its SVG rasterised through an image, never a document", async () => {
  const { doc, win, requested } = page([{ rel: "icon", type: "image/svg+xml", href: "/brand/logo.svg" }],
    { served: { "https://site.example/brand/logo.svg": true } });
  const result = await probe(doc, win);
  assert.equal(result.faviconUrl, png("https://site.example/brand/logo.svg"));
  assert.equal(result.svg, true);
  assert.equal(requested[0].crossOrigin, null, "a same-origin icon loads normally");
});

test("falls back to SVG when every raster icon fails to load", async () => {
  const { doc, win } = page([
    { rel: "shortcut icon", href: "/missing.ico" },
    { rel: "icon", href: "/logo.svg" },
  ], { served: { "https://site.example/logo.svg": true } });
  assert.equal((await probe(doc, win)).faviconUrl, png("https://site.example/logo.svg"));
});

test("cross-origin icons load without credentials and a tainted canvas yields nothing", async () => {
  const { doc, win, requested } = page([{ rel: "icon", type: "image/svg+xml", href: "https://cdn.example/i.svg" }],
    { served: { "https://cdn.example/i.svg": true }, taintedOrigins: ["https://cdn.example"] });
  assert.equal(await probe(doc, win), null);
  assert.equal(requested[0].crossOrigin, "anonymous");
});

test("ignores script URLs, unknown types and non-icon links; returns null without icons", async () => {
  const { doc, win, requested } = page([
    { rel: "icon", href: "javascript:alert(1)" },
    { rel: "icon", type: "text/html", href: "/x.html" },
    { rel: "mask-icon", href: "/mask.svg" },
    { rel: "preload", href: "/logo.png" },
  ]);
  assert.equal(await probe(doc, win), null);
  assert.deepEqual(requested, []);
});

test("a hanging icon is abandoned after the time limit and the next candidate is tried", async () => {
  const { doc, win } = page([
    { rel: "icon", type: "image/png", href: "/slow.png" },
    { rel: "icon", type: "image/svg+xml", href: "/fast.svg" },
  ], { served: { "https://site.example/slow.png": "hang", "https://site.example/fast.svg": true } });
  const started = Date.now();
  const result = await probe(doc, win, { timeoutMs: 40 });
  assert.equal(result.faviconUrl, png("https://site.example/fast.svg"));
  assert.ok(Date.now() - started < 1000);
});

test("the icon is cached per origin and shown at once on the next visit, with history", async () => withBrowser(async ({ component, storage }) => {
  const icon = png("svg-rasterised");
  component.newTab({ id: "t1", url: "https://os.site.example/docs" });
  component.bus.emit("tab:url", { tabId: "t1", url: "https://os.site.example/docs" });
  // The page is still loading, for example in a redirect: this can be the icon of the page before, so it is not kept.
  const loading = component.tabs.find((tab) => tab.id === "t1"); loading.isLoading = true;
  component.bus.emit("tab:favicon", { tabId: "t1", faviconUrl: png("page before") });
  assert.equal(component.faviconCache.get(loading.url), null);
  loading.isLoading = false;
  component.bus.emit("tab:favicon", { tabId: "t1", faviconUrl: icon });
  assert.equal(component.tabs.find(t => t.id === "t1").favicon, icon);
  assert.equal(component.historyStore.get().find(e => e.url === "https://os.site.example/docs").favicon, icon,
    "the first visit's history entry gets the icon");
  assert.ok(storage.get(BrowserFaviconCache.STORAGE_KEY)?.includes("https://os.site.example"));

  component.newTab({ id: "t2", url: "https://os.site.example/other" });
  assert.equal(component.tabs.find(t => t.id === "t2").favicon, icon, "a new tab on the origin shows it before loading");
  component.newTab({ id: "t3", url: "https://elsewhere.example/" });
  component.bus.emit("tab:url", { tabId: "t3", url: "https://elsewhere.example/" });
  assert.equal(component.tabs.find(t => t.id === "t3").favicon, null, "no icon leaks to another origin");

  component.bus.clearBrowsingData = async () => ({ ok: true });
  await component.clearBrowsingData({ types: ["history"] });
  assert.equal(storage.has(BrowserFaviconCache.STORAGE_KEY), false, "clearing history clears the cache");
}));

test("a private window keeps icons in memory only", async () => withBrowser(async ({ component, storage }) => {
  component.newTab({ id: "p1", url: "https://os.site.example/" });
  component.bus.emit("tab:url", { tabId: "p1", url: "https://os.site.example/" });
  component.bus.emit("tab:favicon", { tabId: "p1", faviconUrl: png("private") });
  component.newTab({ id: "p2", url: "https://os.site.example/next" });
  assert.equal(component.tabs.find(t => t.id === "p2").favicon, png("private"));
  assert.deepEqual([...storage.keys()].filter(key => key.includes("favicon")), []);
}, { incognito: true }));

test("the cache refuses non-PNG or oversized icons and bounds its origins", () => {
  const map = new Map();
  const cache = new BrowserFaviconCache({ getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) });
  assert.equal(cache.set("https://a.example/", "data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(cache.set("https://a.example/", `data:image/png;base64,${"A".repeat(BrowserFaviconCache.MAX_BYTES)}`), false);
  assert.equal(cache.set("file:///etc/passwd", png("x")), false);
  for (let i = 0; i <= BrowserFaviconCache.MAX_ORIGINS; i++) cache.set(`https://s${i}.example/`, png(`i${i}`));
  assert.equal(cache.get("https://s0.example/x"), null, "the oldest origin is dropped");
  assert.equal(cache.get(`https://s${BrowserFaviconCache.MAX_ORIGINS}.example/`), png(`i${BrowserFaviconCache.MAX_ORIGINS}`));
});

test("the shell runs the page script in the Browser's private world after WebKit reports no icon", () => {
  const module = readFileSync(new URL("../../../shell/src/browser_favicon.rs", import.meta.url), "utf8");
  assert.match(module, /include_str!\("\.\.\/\.\.\/apps\/browser\/src\/client\/BrowserPageFavicon\.js"\)/);
  assert.match(module, /call_async_javascript_function\(\s*&probe_body\(\),\s*None,\s*Some\(world\)/);
  assert.match(module, /favicon\(\)\.is_some\(\)/, "skips sites WebKit already has an icon for");
  const browser = readFileSync(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
  assert.match(browser, /browser_favicon::fetch_declared_icon\(wv, PAGE_WORLD,/);
});

test("an icon that is too large is made smaller once and stored, not dropped", async () => withBrowser(async ({ component, storage }) => {
  const large = `data:image/png;base64,${"A".repeat(40_000)}`, drawn = [], create = document.createElement;
  document.createElement = tag => {
    if (tag === "img") return { naturalWidth: 256, naturalHeight: 128, set src(value) { assert.equal(value, large); queueMicrotask(() => this.onload()); } };
    if (tag !== "canvas") return create(tag);
    return { getContext: () => ({ drawImage() {} }), toDataURL() { drawn.push([this.width, this.height]); return this.width > 48 ? large : png(`small ${this.width}`); } };
  };
  try {
    component.newTab({ id: "t1", url: "https://big.example/" });
    component.bus.emit("tab:favicon", { tabId: "t1", faviconUrl: large });
    await new Promise(resolve => setTimeout(resolve, 5));
  } finally { document.createElement = create; }
  assert.deepEqual(drawn, [[64, 32], [48, 24]]);
  assert.equal(new BrowserFaviconCache(component.profileStorage).get("https://big.example/"), png("small 48"));
}));
