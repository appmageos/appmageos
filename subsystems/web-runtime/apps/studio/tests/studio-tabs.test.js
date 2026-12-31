// Studio is tabbed, one tab per open project, with a Home tab (UI spec §1, decided 2026-12-12).
// The tab model decides which tab a command acts on and what the window remembers.
import { test, expect, describe } from "bun:test";
import { StudioTabs, MODES } from "../src/client/tabs/StudioTabs.js";

const ids = () => { let n = 0; return () => `t${++n}`; };
const model = () => new StudioTabs({ newId: ids() });
const code = fn => { try { fn(); } catch (error) { return error.code; } return null; };

describe("opening projects", () => {
  test("the Home tab in front becomes the project's tab; a second project opens a new tab after it", () => {
    const m = model();
    const home = m.home();
    const a = m.openProject("alpha", "Alpha");
    expect(a).toMatchObject({ reused: true, created: false });
    expect(a.tab.id).toBe(home.id);
    expect(a.tab).toMatchObject({ kind: "project", project: "alpha", title: "Alpha", mode: "edit" });
    const b = m.openProject("beta");
    expect(b.created).toBe(true);
    expect(m.tabs.map(t => t.project)).toEqual(["alpha", "beta"]);
    expect(m.activeId).toBe(b.tab.id);
  });

  test("opening a project that is already open focuses its tab and creates nothing", () => {
    const m = model();
    m.home();
    const a = m.openProject("alpha").tab;
    m.openProject("beta");
    const again = m.openProject("alpha");
    expect(again).toMatchObject({ created: false, reused: false });
    expect(again.tab.id).toBe(a.id);
    expect(m.activeId).toBe(a.id);
    expect(m.tabs).toHaveLength(2);
  });

  test("closing the last tab leaves a Home tab; closing the active one fronts its neighbour", () => {
    const m = model();
    m.home();
    const a = m.openProject("alpha").tab, b = m.openProject("beta").tab;
    expect(m.close(b.id).active).toBe(a.id);
    const last = m.close(a.id);
    expect(m.tabs).toHaveLength(1);
    expect(m.active.kind).toBe("home");
    expect(last.active).toBe(m.active.id);
  });

  test("modes are per tab and only the built ones", () => {
    const m = model();
    m.home();
    const a = m.openProject("alpha").tab, b = m.openProject("beta").tab;
    m.setMode(a.id, "export");
    expect([a.mode, b.mode]).toEqual(["export", "edit"]);
    expect(MODES).toEqual(["edit", "media", "export"]);
    expect(code(() => m.setMode(a.id, "color"))).toBe("INVALID_INPUT");
  });

  test("pinned tabs stay first; a drag's order is kept", () => {
    const m = model();
    m.home();
    const a = m.openProject("alpha").tab, b = m.openProject("beta").tab, c = m.openProject("gamma").tab;
    m.reorder([c.id, a.id, b.id]);
    expect(m.tabs.map(t => t.project)).toEqual(["gamma", "alpha", "beta"]);
    m.pin(b.id, true);
    expect(m.tabs.map(t => t.project)).toEqual(["beta", "gamma", "alpha"]);
  });
});

describe("the tab a command acts on (UI spec §1, agent targeting)", () => {
  test("by default the active tab; named by tab id or by project id", () => {
    const m = model();
    m.home();
    const a = m.openProject("alpha").tab, b = m.openProject("beta").tab;
    expect(m.resolve().id).toBe(b.id);
    expect(m.resolve(a.id).id).toBe(a.id);
    expect(m.resolve("alpha").id).toBe(a.id);
    expect(code(() => m.resolve("nope"))).toBe("TARGET_NOT_FOUND");
  });

  test("naming nothing with Home in front: AMBIGUOUS_TARGET when projects are open, listing them; NO_DOCUMENT when none", () => {
    const m = model();
    m.home();
    expect(code(() => m.resolve())).toBe("NO_DOCUMENT");
    m.openProject("alpha");
    m.openProject("beta");
    m.home();
    let error = null;
    try { m.resolve(); } catch (e) { error = e; }
    expect(error.code).toBe("AMBIGUOUS_TARGET");
    expect(error.details.tabs.filter(t => t.kind === "project").map(t => t.project)).toEqual(["alpha", "beta"]);
    // the Home tab itself is never a target
    expect(code(() => m.resolve(m.active.id))).toBe("TARGET_NOT_FOUND");
  });
});

describe("session restore", () => {
  test("tabs, modes, pins and the active tab come back; missing projects are dropped", () => {
    const m = model();
    m.home();
    const a = m.openProject("alpha", "Alpha").tab;
    m.openProject("beta");
    const c = m.openProject("gamma").tab;
    m.setMode(a.id, "export");
    m.pin(c.id, true);
    a.previewOpen = true;
    m.select(a.id);
    const saved = JSON.parse(JSON.stringify(m.serialize()));
    const back = StudioTabs.restore(saved, new Set(["alpha", "gamma"]), { newId: ids() });
    expect(back.tabs.map(t => [t.project, t.mode, t.pinned])).toEqual([["gamma", "edit", true], ["alpha", "export", false]]);
    expect(back.active.project).toBe("alpha");
    expect(back.active.previewOpen).toBe(true);
    expect(back.active.title).toBe("Alpha");
  });

  test("nothing remembered, or nothing left, gives one Home tab; duplicates and bad entries are ignored", () => {
    expect(StudioTabs.restore(null).tabs.map(t => t.kind)).toEqual(["home"]);
    expect(StudioTabs.restore({ v: 1, tabs: [{ kind: "project", project: "gone" }] }, new Set()).tabs.map(t => t.kind)).toEqual(["home"]);
    const r = StudioTabs.restore({ v: 1, active: 0, tabs: [{ kind: "project", project: "a", mode: "bogus" }, { kind: "project", project: "a" }, { kind: "weird" }, null] }, null);
    expect(r.tabs).toHaveLength(1);
    expect(r.active).toMatchObject({ project: "a", mode: "edit" });
    expect(StudioTabs.restore({ v: 99, tabs: [{ kind: "project", project: "a" }] }).tabs.map(t => t.kind)).toEqual(["home"]);
  });
});

test("the open projects are remembered when the window goes, before their timer would have done it", async () => {
  const { OsStudioApp } = await import("../src/client/components/OsStudioApp.js");
  const before = globalThis.localStorage, kept = [];
  globalThis.localStorage = { setItem: (_key, text) => kept.push(JSON.parse(text)) };
  try {
    const m = model(), app = Object.assign(Object.create(OsStudioApp.prototype), { tabsModel: m, config: {} });
    m.openProject("alpha", "Alpha");
    app.tabsChanged();
    await app.keepLastChanges({ closing: true });
    expect(JSON.stringify(kept)).toContain("alpha");
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(kept).toHaveLength(1);
  } finally { globalThis.localStorage = before; }
});
