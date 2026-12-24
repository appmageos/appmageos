// TASK-903: Settings' "Documentation & Help" opens System › Help, which shows the guides
// installed with Settings (offline). The online documentation address is the server's
// (HelpRpc.getOnlineDocsUrl, from OSSupernet.getPortalUrl()), and its button follows the one
// connectivity signal.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

globalThis.window ??= {};
const { default: HelpPanel } = await import("../src/client/components/panels/HelpPanel.js");
const { HELP_HOME, onlineDocsState, resolveGuideLink } = await import("../src/client/components/panels/helpers/helpGuide.js");

const NOTES = {
  online: "These guides came with AppMageOS and work without the internet.",
  offline: "You are offline. The guides below came with AppMageOS and work without the internet.",
  blocked: "This network needs you to sign in before the online documentation opens. The guides below work without it.",
};

function element() {
  const listeners = {};
  const attrs = {};
  return {
    hidden: false, disabled: false, textContent: "", innerHTML: "", dataset: {}, listeners,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; }, getAttribute: (k) => attrs[k],
    querySelectorAll: () => [], attrs,
  };
}

function world({ connectivity = { state: "available" }, guides = {}, portalDocs = "https://portal.example.test/docs" } = {}) {
  const calls = [];
  let listener = null;
  const els = { "#help-online": element(), "#help-online-note": element(), "#help-guide": element(), "#help-back": element() };
  const container = { set innerHTML(_v) {}, querySelector: (sel) => els[sel] || null };
  const shell = {
    t: (key) => key,
    escapeHtml: (s) => String(s),
    log: { warn: () => {} },
    showStatus: (text, type) => calls.push(["status", text, type]),
    connectivity: async () => connectivity,
    onConnectivity: (fn) => { listener = fn; return () => { listener = null; }; },
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "HelpRpc.getGuide") return guides[params.reference] ? { ok: true, reference: params.reference, app: "org.appmage.Settings", title: "T", markdown: guides[params.reference] } : { ok: false, code: "GUIDE_NOT_FOUND" };
      if (method === "HelpRpc.getOnlineDocsUrl") return { ok: true, url: portalDocs };
      return { ok: true };
    },
  };
  window.marked = { Marked: class { parse(md) { return `<p>${md}</p>`; } } };
  window.DOMPurify = { addHook() {}, removeHook() {}, sanitize: (html) => html };
  return { calls, els, container, shell, change: (c) => listener?.(c) };
}

test("AC1: the menu item opens System › Help; no appmage.online address is left in Settings", async () => {
  const source = await readFile(new URL("../src/client/components/OsSettingsApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /appmage\.online/u);
  const item = /id: "settings\.open-documentation"[\s\S]*?action: \(\) => ([^\n]+)/u.exec(source);
  assert.ok(item, "the Documentation & Help menu item exists");
  assert.equal(item[1].trim(), 'this.openSettingsPanel({ panelId: "help" })');
  const shell = await readFile(new URL("../src/client/components/OsSettingsShell.js", import.meta.url), "utf8");
  assert.match(shell, /"environment", "help", "about"\]/u, "Help is in the System section, before About");
  assert.equal(HelpPanel.id, "help");
});

test("AC2: Help shows the installed Settings guide through HelpRpc.getGuide, and guide links open here", async () => {
  const w = world({ guides: { [HELP_HOME]: "# Settings\n[Display](display.md)", "org.appmage.Settings/panels/display": "# Display" } });
  const panel = new HelpPanel();
  await panel.render(w.shell, w.container);
  assert.deepEqual(w.calls[0], ["HelpRpc.getGuide", { reference: HELP_HOME }]);
  assert.match(w.els["#help-guide"].innerHTML, /# Settings/u);
  assert.equal(w.els["#help-back"].hidden, true);

  const link = { getAttribute: () => "display.md" };
  await w.els["#help-guide"].listeners.click({ target: { closest: () => link }, preventDefault() {} });
  assert.deepEqual(w.calls.at(-1), ["HelpRpc.getGuide", { reference: "org.appmage.Settings/panels/display" }]);
  assert.match(w.els["#help-guide"].innerHTML, /# Display/u);
  assert.equal(w.els["#help-back"].hidden, false, "Back returns to the previous guide");
  await w.els["#help-back"].listeners.click();
  assert.deepEqual(w.calls.at(-1), ["HelpRpc.getGuide", { reference: HELP_HOME }]);
  assert.ok(!w.calls.some(([m]) => m === "DesktopAppRegistryRpc.launchApp"), "reading guides opens no website");
});

test("AC3: the online button opens the server's address in the Browser, not a fixed host", async () => {
  const w = world({ guides: { [HELP_HOME]: "# S" }, portalDocs: "https://self-hosted.example.test/docs" });
  const panel = new HelpPanel();
  await panel.render(w.shell, w.container);
  await w.els["#help-online"].listeners.click();
  assert.deepEqual(w.calls.slice(-2), [
    ["HelpRpc.getOnlineDocsUrl", {}],
    ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Browser", url: "https://self-hosted.example.test/docs" }],
  ]);
});

test("AC4: offline or behind a network sign-in page the online button is greyed with a note; it comes back by itself", async () => {
  const w = world({ connectivity: { state: "unavailable" }, guides: { [HELP_HOME]: "# S" } });
  const panel = new HelpPanel();
  await panel.render(w.shell, w.container);
  assert.equal(w.els["#help-online"].disabled, true);
  assert.equal(w.els["#help-online-note"].textContent, NOTES.offline);
  assert.match(w.els["#help-guide"].innerHTML, /# S/u, "the installed guide still shows offline");
  w.change({ state: "blocked" });
  assert.equal(w.els["#help-online"].disabled, true);
  assert.equal(w.els["#help-online-note"].textContent, NOTES.blocked);
  w.change({ state: "available" });
  assert.equal(w.els["#help-online"].disabled, false);
  assert.equal(w.els["#help-online-note"].textContent, NOTES.online);
  assert.equal(onlineDocsState({ state: "unknown" }).enabled, true, "unknown is never offline");
  panel.destroy();
});

test("AC5: a guide that cannot be read shows a translated message, not an error", async () => {
  const w = world({ guides: {} });
  const panel = new HelpPanel();
  await panel.render(w.shell, w.container);
  assert.match(w.els["#help-guide"].innerHTML, /This guide could not be opened\./u);
  w.shell.rpc = async () => { throw new Error("boom"); };
  await w.els["#help-online"].listeners.click();
  assert.deepEqual(w.calls.at(-1), ["status", "The online documentation could not be opened.", "error"]);
});

test("AC5: every new Help string is in all five dictionaries", async () => {
  const i18n = new URL("../../system-ui-server/src/client/i18n/", import.meta.url);
  const keys = ["Help", "Back", "Read the online documentation", "This guide could not be opened.", "The online documentation could not be opened.", ...Object.values(NOTES)];
  for (const lang of ["en", "es", "ta", "hi", "ar"]) {
    const table = JSON.parse(await readFile(new URL(`${lang}.json`, i18n), "utf8"));
    for (const key of keys) assert.ok(typeof table[key] === "string" && table[key].length > 0, `${lang} has "${key}"`);
  }
});

test("guide links: relative .md stays in the app's guides; web links go to the Browser; the rest go nowhere", () => {
  const here = "org.appmage.Settings/panels/index";
  assert.deepEqual(resolveGuideLink("display.md", here), { kind: "guide", reference: "org.appmage.Settings/panels/display" });
  assert.deepEqual(resolveGuideLink("./wifi.md#saved", here), { kind: "guide", reference: "org.appmage.Settings/panels/wifi" });
  assert.deepEqual(resolveGuideLink("../index.md", here), { kind: "guide", reference: "org.appmage.Settings/index" });
  assert.deepEqual(resolveGuideLink("panels/index.md", "org.appmage.Settings/index"), { kind: "guide", reference: "org.appmage.Settings/panels/index" });
  assert.deepEqual(resolveGuideLink("https://example.test/a", here), { kind: "web", url: "https://example.test/a" });
  for (const href of ["../../outside.md", "/docs/user/x.md", "#top", "javascript:alert(1)", "file:///etc/passwd", "picture.png", ""]) {
    assert.deepEqual(resolveGuideLink(href, here), { kind: "none" }, href);
  }
});
