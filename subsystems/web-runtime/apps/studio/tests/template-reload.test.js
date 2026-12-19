// A template pushed to a running Studio applies without a restart (2026-12-11): a live preview stayed on a
// compile error ("Unrecognized key(s): 'glyph'") after brand-lower-third gained a param, because the library was read
// only at startup and the preview recompiled only when the document changed. Now a changed file is re-registered on
// use, the registry's generation is part of the preview's stamp, and a patch that adds a param the instance's template
// does not know is refused instead of landing and failing live.
import { test, expect } from "bun:test";
import { mkdtemp, writeFile, mkdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { loadTemplateLibrary, refreshTemplateLibrary, templateSha } from "../src/server/engine/plugins/library.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { PreviewLive } from "../src/server/services/PreviewLive.js";

const page = params => `<script type="application/json" id="studio-template">${JSON.stringify({ id: "label", title: "L", description: "d", params })}</script><div></div>`;
const V1 = page({ text: { type: "string", required: true } });
const V2 = page({ text: { type: "string", required: true }, glyph: { type: "enum", values: ["music"] } });

async function bump(file, seconds) { const t = new Date(Date.now() + seconds * 1000); await utimes(file, t, t); }

test("a changed library template is re-registered with its new params; an unchanged one is left alone", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-reload-"));
  try {
    const file = path.join(dir, "label.html");
    await writeFile(file, V1);
    const registry = createDefaultRegistry();
    const library = await loadTemplateLibrary(registry, { dir });
    expect(registry.get("label").impl.library.sha256).toBe(templateSha(V1));
    expect(() => registry.parseParams("label", { text: "x", glyph: "music" })).toThrow(/glyph/);
    expect(await refreshTemplateLibrary(registry, library)).toEqual([]); // nothing changed on disk

    const generation = registry.generation;
    await writeFile(file, V2);
    await bump(file, 5);
    expect(await refreshTemplateLibrary(registry, library)).toEqual(["label"]);
    expect(registry.parseParams("label", { text: "x", glyph: "music" })).toEqual({ text: "x", glyph: "music" });
    expect(registry.get("label").impl.library.sha256).toBe(templateSha(V2));
    expect(registry.generation).toBeGreaterThan(generation);

    // a touched file with the same content is not re-registered; a broken edit keeps the last good registration
    await bump(file, 10);
    expect(await refreshTemplateLibrary(registry, library)).toEqual([]);
    await writeFile(file, "<html>half-written</html>");
    await bump(file, 15);
    expect(await refreshTemplateLibrary(registry, library)).toEqual([]);
    expect(library.errors[0]).toMatch(/label\.html/);
    expect(registry.parseParams("label", { text: "x", glyph: "music" }).glyph).toBe("music");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a failed live compile is retried when the plugin registry changes, without a document change", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "live-reload-"));
  try {
    for (const f of ["document.json", "assets.json", "structure.json", "timeline.json"]) await writeFile(path.join(dir, f), "{}");
    await mkdir(path.join(dir, "compositions"));
    const registry = { generation: 1 };
    let n = 0, known = false;
    const live = new PreviewLive({ open: async () => ({ dir }), registry }, Error, {
      compile: async () => { n++; return n === 1 || known ? { rev: `r${n}` } : { problems: ["Unrecognized key(s) in object: 'glyph'"], state: { revision: "r2" } }; },
    });
    live.manifest = async (_spec, c) => ({ manifest: { revision: c.rev, pending: [] }, serve: new Map() });
    const spec = { project: "p" };
    expect((await live.planJson(spec)).body.error).toBe(null);
    await writeFile(path.join(dir, "timeline.json"), "{ }");
    await bump(path.join(dir, "timeline.json"), 5);
    expect((await live.planJson(spec)).body.error.problems[0]).toMatch(/glyph/); // the edit the running Studio refused
    expect((await live.planJson(spec)).body.error).not.toBe(null);               // same document, same registry: cached
    known = true;                    // the template is reloaded with the param...
    registry.generation += 1;        // ...which bumps the registry's generation
    const after = await live.planJson(spec);
    expect(after.body.error).toBe(null);
    expect(after.body.revision).toBe("r3");
    expect(n).toBe(3); // compiled once more, not on every read
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a patch that gives a template a param it does not know is refused; one that leaves an older problem alone lands", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "doc-params-"));
  try {
    await writeFile(path.join(dir, "label.html"), V1);
    const registry = createDefaultRegistry();
    await loadTemplateLibrary(registry, { dir });
    const d = await StudioDocument.create(path.join(dir, "p.amstudio"), { title: "P" }, { registry });
    await d.patch([{ op: "add", path: "/presentation/tracks/-", value: { id: "ov", kind: "composition", clips: [{ id: "c1", template: "label", params: { text: "a" }, at: 0, duration: 2 }] } }], { registry });
    await expect(d.patch([{ op: "add", path: "/presentation/tracks/0/clips/0/params/glyph", value: "music" }], { registry }))
      .rejects.toMatchObject({ problems: [expect.stringMatching(/clip c1 template label params: .*glyph/)] });

    // a document already holding such a param (the template changed under it) still takes unrelated patches
    const loose = createDefaultRegistry();
    await writeFile(path.join(dir, "label.html"), V2);
    await loadTemplateLibrary(loose, { dir });
    await d.patch([{ op: "add", path: "/presentation/tracks/0/clips/0/params/glyph", value: "music" }], { registry: loose });
    const r = await d.patch([{ op: "replace", path: "/document/title", value: "P2" }], { registry });
    expect(r.revision).toBeTruthy();
    expect((await d.state(registry)).errors.some(e => /glyph/.test(e))).toBe(true); // still reported, never hidden
  } finally { await rm(dir, { recursive: true, force: true }); }
});
