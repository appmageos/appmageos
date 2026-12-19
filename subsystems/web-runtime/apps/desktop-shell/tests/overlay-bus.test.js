// Menu messages between the desktop's pages are not stored (2026-12-17). Through localStorage, every
// menu that opened or closed was a synced save, and on a slow USB stick a save takes seconds.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { OverlayBus, overlayBus, savePageCopy } from "@appmage/app-sdk/hosting";
import { OsDesktopPanel } from "../src/client/components/panel/OsDesktopPanel.js";
import { OsContextMenu } from "../src/client/components/overlays/OsContextMenu.js";

/** Pages of one session. Messages arrive in order when deliver() runs, as between processes. */
function pages() {
  const open = new Set(), waiting = [];
  return {
    page(id, now = () => 1000) {
      const channel = { postMessage: (data) => { for (const other of open) if (other !== channel) waiting.push([other, structuredClone(data)]); }, close: () => open.delete(channel) };
      open.add(channel);
      return new OverlayBus({ channel, id, now });
    },
    deliver() { while (waiting.length) { const [to, data] = waiting.shift(); to.onmessage?.({ data }); } },
  };
}

test("every page learns which menu is open, and each change is told once", () => {
  const net = pages(), panel = net.page("panel"), overlay = net.page("overlay");
  net.deliver();
  const heard = [];
  overlay.onOpenMenu((name, { own }) => heard.push([name, own]));
  panel.setOpenMenu("launcher");
  assert.equal(panel.openMenu(), "launcher", "at once in the page itself");
  net.deliver();
  panel.setOpenMenu("launcher"); net.deliver();
  overlay.setOpenMenu(""); net.deliver();
  assert.deepEqual(heard, [["launcher", false], ["", true]]);
  assert.equal(panel.openMenu(), "");
});

test("a page that opens late gets the menu that is open now", () => {
  const net = pages(), panel = net.page("panel");
  panel.setOpenMenu("quick"); net.deliver();
  const late = net.page("late"), heard = [];
  late.onOpenMenu((name) => heard.push(name));
  net.deliver();
  assert.equal(late.openMenu(), "quick");
  assert.deepEqual(heard, ["quick"]);
});

test("an answer to a late page never undoes what that page already knows", () => {
  const net = pages(), panel = net.page("panel", () => 1000);
  panel.setOpenMenu("quick"); net.deliver();
  const late = net.page("late", () => 2000);
  late.setOpenMenu("");
  net.deliver();
  assert.equal(late.openMenu(), "");
  assert.equal(panel.openMenu(), "");
});

test("two pages writing at the same moment end up agreeing, also after the clock was set back", () => {
  const net = pages();
  let clock = 5000;
  const a = net.page("a", () => clock), b = net.page("b", () => clock);
  a.setOpenMenu("launcher"); b.setOpenMenu("tasks"); net.deliver();
  assert.equal(a.openMenu(), b.openMenu());
  clock = 10;
  a.setOpenMenu(""); net.deliver();
  assert.equal(b.openMenu(), "", "the newer write wins although the clock went back");
});

test("a chosen menu entry reaches the other pages, and nobody who opens later", () => {
  const net = pages(), menu = net.page("menu"), desktop = net.page("desktop");
  net.deliver();
  const got = [];
  desktop.onMenuAction((action) => got.push(action));
  menu.sendMenuAction({ action: "new-folder", clickId: "1" }); net.deliver();
  net.page("late").onMenuAction(() => assert.fail("an old choice ran again"));
  net.deliver();
  assert.deepEqual(got, [{ action: "new-folder", clickId: "1" }]);
});

test("opening and closing a menu from the panel stores nothing", async () => {
  const prior = globalThis.localStorage, writes = [];
  globalThis.localStorage = { getItem: () => null, setItem: (key) => writes.push(key), removeItem: (key) => writes.push(key) };
  const panel = Object.create(OsDesktopPanel.prototype);
  Object.defineProperty(panel, "log", { value: { error() {} } });
  Object.assign(panel, { panelSettings: { layout: {} }, panelContext: { position: "top" }, panelId: "top", updateAppletHighlights() {}, rpc: async () => ({ success: true, requestId: "r", generation: 1 }) });
  try {
    await panel.openShellOverlay("launcher", { strict: true });
    assert.equal(overlayBus().openMenu(), "launcher");
    await panel.openShellOverlay("launcher", { strict: true });
    assert.equal(overlayBus().openMenu(), "");
    assert.deepEqual(writes, []);
  } finally { globalThis.localStorage = prior; }
});

test("no page keeps menu messages in localStorage any more", async () => {
  const roots = ["desktop-shell/src/client", "agent/src/client", "files/src/client"].map((dir) => new URL(`../../${dir}/`, import.meta.url));
  for (const root of roots) {
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
      const source = await readFile(`${entry.parentPath}/${entry.name}`, "utf8");
      assert.doesNotMatch(source, /(?:setItem|getItem|e\.key ===|event\?\.key ===)\s*\(?\s*["'](?:activeOverlay|appmage\.context_menu\.\w+|appmage\.dock\.contextMenu)["']/u, entry.name);
    }
  }
  assert.ok(OsContextMenu);
});

test("a setting's page copy is written only when it changed", () => {
  const store = new Map(), writes = [];
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { writes.push(k); store.set(k, v); } };
  assert.equal(savePageCopy("panel", { position: "top" }, storage), true);
  assert.equal(savePageCopy("panel", { position: "top" }, storage), false);
  assert.equal(savePageCopy("theme", "dark", storage), true);
  assert.equal(savePageCopy("theme", "dark", storage), false);
  assert.equal(savePageCopy("panel", { position: "bottom" }, storage), true);
  assert.deepEqual(writes, ["panel", "theme", "panel"]);
  assert.equal(store.get("theme"), "dark", "text is kept as it is");
});

test("boot marks stay out of the session log unless the log level is DEBUG, and are always kept", async () => {
  const html = await readFile(new URL("../../system-ui-server/src/client/index.html", import.meta.url), "utf8");
  const start = html.indexOf("const __bootT0"), end = html.indexOf("window.bootMark = bootMark;");
  for (const [level, lines] of [[null, 0], ["INFO", 0], ["DEBUG", 1]]) {
    const sent = [], logged = [];
    const window = { appClient: { socket: { emit: (name, mark) => sent.push([name, mark.name]) } } };
    new Function("window", "performance", "console", "localStorage", "__bootSurface", `${html.slice(start, end)}; bootMark("html-init");`)(window, { now: () => 1 }, { log: (line) => logged.push(line) }, { getItem: () => level }, "desktop");
    assert.equal(logged.length, lines, String(level));
    assert.deepEqual(sent, [["boot:mark", "html-init"]], "the journal still gets it");
    assert.equal(window.__bootMarks.length, 1, "the performance tools still read it");
  }
});
