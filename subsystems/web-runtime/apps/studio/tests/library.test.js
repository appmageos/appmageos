// Template library: every shipped template loads, declares valid params and
// produces a seekable page; a broken template is reported without blocking others.
import { describe, test, expect } from "bun:test";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadTemplateLibrary, LIBRARY_DIR, specToZod } from "../src/server/engine/plugins/library.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { compositionHazards } from "../src/server/engine/compositions/runtime.js";

const examples = {
  "kinetic-title": { title: "AppMageOS", tagline: "The AI-first operating system" },
  callout: { text: "Settings", detail: "Theme and wallpaper", target: { x: 0.3, y: 0.4 } },
  spotlight: { box: { x: 0.2, y: 0.2, w: 0.3, h: 0.2 }, label: "Quick settings" },
  "feature-list": { heading: "Everything built in", items: [{ title: "Mail", detail: "All accounts" }, { title: "Office" }, { title: "Chat" }] },
  wipe: { text: "Next" },
  chapter: { eyebrow: "Chapter 2", title: "Just ask", subtitle: "The assistant does it for you" },
  typewriter: { text: "Switch my desktop to light mode", look: "search" },
  "click-ripple": { clicks: [{ t: 0.5, x: 0.4, y: 0.3 }, { t: 1.8, x: 0.6, y: 0.7 }] },
  "quote-card": { quote: "One sentence, and it's done.", attribution: "AppMageOS Assistant" },
  "chapter-progress": { chapters: ["Meet", "Just ask", "Make it yours"], current: 1 },
  "logo-reveal": { name: "AppMageOS", tagline: "The AI-first operating system" },
  dip: { text: "Later" },
  diagram: { title: "How a video is made", nodes: [{ id: "a", label: "Shot list", x: 0.2, y: 0.5 }, { id: "b", label: "Takes", x: 0.5, y: 0.5, shape: "round" }], edges: [{ from: "a", to: "b", label: "shoot" }] },
  handwriting: { lines: ["Story first", "Then record"], emphasis: "circle", emphasize: 0 },
  "stat-counter": { stats: [{ value: 40, suffix: "+", label: "apps" }, { value: 100, suffix: "%", label: "local" }] },
  "brand-title": { kicker: "Introducing", title: "AppMageOS", subtitle: "Built for the AI-native era" },
  "brand-chapter": { number: "02", title: "Talk to it", subtitle: "Several things in one sentence" },
  "brand-lower-third": { text: "Projects", detail: "Tasks, milestones and documents", icon: true },
  "brand-cards": { heading: "Safe by design", items: [{ icon: "lock", title: "Read-only core", detail: "The system cannot be changed underneath you" }, { icon: "rollback", title: "Updates roll back" }, { title: "Default icon" }] },
  "brand-end-card": { headline: "Your computer finally works for you", cta: "Try the preview", url: "os.appmage.online" },
  "speed-badge": { rate: 6 },
  "light-sweep": { direction: "right" },
  "logo-wipe": { x: 0.5, y: 0.5 },
  "caption-clean": { text: "Ask it to move your meeting." },
  "caption-karaoke": { text: "Ask it to move", words: [{ w: "Ask", s: 0.1, e: 0.3 }, { w: "it", s: 0.35, e: 0.45 }, { w: "to", s: 0.5, e: 0.6 }, { w: "move", s: 0.65, e: 0.9 }] },
  "caption-bold": { text: "Move my meeting", position: "upper-third" },
  "caption-minimal": { text: "The picture carries the story." },
  "brand-opener": { mode: "menus", statement: "Thirty years of clicking through menus." },
  "feature-reel": { heading: "Safe by design", items: [{ icon: "key", art: "password", title: "Your password" }, { icon: "rollback", art: "rollback", title: "Rolls back" }] },
  "action-stream": { total: 1411, shown: "1,400+", categories: [{ label: "Settings", count: 336 }], phrases: [{ text: "Turn on sync" }] },
  "time-lapse": { label: "Building", minutes: 4, steps: ["Plan", "Write the code", "Test", "Install"] },
};

describe("template library", () => {
  test("every shipped template loads and has an example here", async () => {
    const registry = createDefaultRegistry();
    const { loaded, errors } = await loadTemplateLibrary(registry);
    expect(errors).toEqual([]);
    const files = (await readdir(LIBRARY_DIR)).filter(f => f.endsWith(".html"));
    expect(loaded.length).toBe(files.length);
    expect(loaded.sort()).toEqual(Object.keys(examples).sort());
  });

  test("params validate with defaults, pages wrap with the runtime, no hazards", async () => {
    const registry = createDefaultRegistry();
    await loadTemplateLibrary(registry);
    for (const [id, params] of Object.entries(examples)) {
      const parsed = registry.parseParams(id, params);
      const p = registry.get(id);
      expect(p.manifest.kind).toBe("template");
      const html = p.impl.html({ params: parsed, width: 1920, height: 1080, duration: p.impl.defaultDuration, locale: "en", fps: 30, assets: {} });
      expect(html).toContain("window.__studio = studio");
      expect(html.indexOf("window.__studio = studio")).toBeLessThan(html.indexOf("const studio = window.__studio"));
      expect(compositionHazards(html)).toEqual([]);
      expect(registry.describe(id).parameters.type).toBe("object");
    }
    expect(() => registry.parseParams("callout", { text: "x" })).toThrow();          // target required
    expect(() => registry.parseParams("kinetic-title", { title: "x", accent: "blue" })).toThrow(); // colour format
  });

  test("a broken template file is reported and the others still load", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "studio-lib-"));
    try {
      await writeFile(path.join(dir, "bad.html"), "<html>no metadata</html>");
      await writeFile(path.join(dir, "good.html"), `<script type="application/json" id="studio-template">{"id":"good","title":"G","description":"d","params":{"n":{"type":"integer","default":2}}}</script>`);
      const registry = createDefaultRegistry();
      const r = await loadTemplateLibrary(registry, { dir });
      expect(r.loaded).toEqual(["good"]);
      expect(r.errors[0]).toMatch(/bad\.html/);
      expect(registry.parseParams("good", {})).toEqual({ n: 2 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a variable named like a window global is a hazard", () => {
    expect(compositionHazards("<script>const top = 1;</script>")[0]).toMatch(/window global/);
    expect(compositionHazards("<script>const topY = 1;</script>")).toEqual([]);
  });

  test("parameter spec types", () => {
    expect(specToZod({ type: "point", required: true }).parse({ x: 0.5, y: 0.5 })).toEqual({ x: 0.5, y: 0.5 });
    expect(() => specToZod({ type: "enum", values: ["a"], required: true }).parse("b")).toThrow();
    expect(() => specToZod({ type: "nope" })).toThrow(/unknown parameter type/);
  });
});

// "Everyday things, by voice" was drawn as "…by voic / e": each letter was its own flex item,
// so a line could break inside a word (2026-12-04). Letters are grouped into unbreakable words.
test("kinetic-title breaks lines between words, never inside one", async () => {
  const { readFile } = await import("node:fs/promises");
  const html = await readFile(new URL("../src/server/library/templates/kinetic-title.html", import.meta.url), "utf8");
  expect(html).toMatch(/\.word \.w \{[^}]*white-space: nowrap/u);
  expect(html).toMatch(/className = "w"/u);
});
