// The one place Settings greys what does not apply here, with the availability
// resolver's words and next step (panels only declare data-requires / data-setting / static requires).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { applyAvailability, availabilityIds, unavailablePanelHtml, UNAVAILABLE_CLASS } from "../src/client/components/panels/helpers/settingAvailability.js";

// A small element tree: enough DOM for the helper (attributes, children, selectors it uses).
function node(tag, attrs = {}, children = []) {
  const el = {
    tagName: tag.toUpperCase(), attrs: { ...attrs }, children: [], parentElement: null, disabled: Boolean(attrs.disabled), listeners: {},
    _html: "",
    get dataset() {
      const out = {};
      for (const [k, v] of Object.entries(el.attrs)) if (k.startsWith("data-")) out[k.slice(5).replace(/-([a-z])/gu, (_, c) => c.toUpperCase())] = v;
      return new Proxy(out, { set: (_, key, value) => { el.attrs[`data-${String(key).replace(/[A-Z]/gu, (c) => `-${c.toLowerCase()}`)}`] = String(value); return true; } });
    },
    classList: {
      set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, contains(c) { return this.set.has(c); },
    },
    hasAttribute: (name) => name in el.attrs,
    getAttribute: (name) => (name in el.attrs ? el.attrs[name] : null),
    setAttribute: (name, value) => { el.attrs[name] = String(value); },
    removeAttribute: (name) => { delete el.attrs[name]; },
    get nextElementSibling() { const siblings = el.parentElement?.children || []; return siblings[siblings.indexOf(el) + 1] || null; },
    get ownerDocument() { return { createElement: (t) => node(t) }; },
    appendChild(child) { child.parentElement = el; el.children.push(child); return child; },
    insertAdjacentElement(where, child) { const list = el.parentElement.children; child.parentElement = el.parentElement; list.splice(list.indexOf(el) + 1, 0, child); return child; },
    remove() { const list = el.parentElement?.children; if (list) list.splice(list.indexOf(el), 1); el.parentElement = null; },
    addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
    set innerHTML(html) { el._html = html; el.children = []; if (html.includes("data-availability-action")) el.appendChild(node("button", { "data-availability-action": "" })); },
    get innerHTML() { return el._html; },
    get textContent() { return el._html.replace(/<[^>]+>/gu, ""); },
    matches(selector) { return selector.split(",").map((s) => s.trim()).some((s) => matchOne(el, s)); },
    closest(selector) { let n = el; while (n) { if (n.matches?.(selector)) return n; n = n.parentElement; } return null; },
    querySelectorAll(selector) { const out = []; const walk = (n) => { for (const c of n.children) { if (c.matches(selector)) out.push(c); walk(c); } }; walk(el); return out; },
    querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
  };
  for (const child of children) el.appendChild(child);
  return el;
}
function matchOne(el, s) {
  const attr = /^\[([a-z-]+)\]$/u.exec(s);
  if (attr) return el.hasAttribute(attr[1]);
  return el.tagName === s.toUpperCase();
}

function page() {
  const backupButton = node("button", { "data-requires": "feature:backupSchedule" });
  const header = node("header", {}, [backupButton, node("button", { "data-action": "attach" })]);
  const syncToggle = node("input", { type: "checkbox" });
  const syncCard = node("div", { "data-requires": "feature:sync" }, [syncToggle]);
  const reopenToggle = node("input", { type: "checkbox" });
  const reopenRow = node("label", { "data-setting": "desktop-behavior.reopenAppsOnLogin" }, [reopenToggle]);
  const accentRow = node("div", { "data-setting": "accent" }, [node("input", { type: "color" })]);
  const root = node("section", {}, [header, syncCard, reopenRow, accentRow]);
  return { root, backupButton, syncCard, syncToggle, reopenRow, reopenToggle, accentRow };
}

const LIVE = (words) => ({ available: false, reason: "live-session", words, action: { kind: "install", label: "Install AppMageOS", rpc: "DesktopAppRegistryRpc.launchApp", params: { id: "org.appmage.Installer" } } });

test("a page asks about every data-requires condition and every data-setting row (qualified by the page's group)", () => {
  const p = page();
  assert.deepEqual(availabilityIds(p.root, { group: "appearance" }).sort(), [
    "feature:backupSchedule", "feature:sync", "setting:appearance.accent", "setting:desktop-behavior.reopenAppsOnLogin",
  ]);
});

test("unavailable elements are greyed, their controls disabled, and the words and action shown; it undoes itself when they apply again", () => {
  const p = page();
  const answers = {
    "feature:backupSchedule": LIVE("Backup plans start once AppMageOS is installed."),
    "feature:sync": LIVE("Sync across your computers starts once AppMageOS is installed."),
    "setting:desktop-behavior.reopenAppsOnLogin": LIVE("Nothing is reopened after a restart while you're trying AppMageOS."),
    "setting:appearance.accent": { available: true },
  };
  const actions = [];
  const t = (k) => `T(${k})`;
  assert.equal(applyAvailability(p.root, answers, { t, onAction: (a) => actions.push(a), group: "appearance" }), 3);
  assert.ok(p.backupButton.classList.contains(UNAVAILABLE_CLASS));
  assert.equal(p.backupButton.disabled, true);
  const buttonNote = p.backupButton.nextElementSibling;
  assert.ok(buttonNote?.hasAttribute("data-availability-note"), "a button gets its note beside it");
  assert.match(buttonNote.innerHTML, /T\(Backup plans start once AppMageOS is installed\.\)/u, "the words go through t()");
  assert.match(buttonNote.innerHTML, /T\(Install AppMageOS\)/u);
  assert.equal(p.syncToggle.disabled, true);
  assert.equal(p.syncCard.getAttribute("aria-disabled"), "true");
  assert.ok(p.syncCard.children.some((c) => c.hasAttribute("data-availability-note")), "a card gets its note inside");
  assert.equal(p.reopenToggle.disabled, true);
  assert.ok(!p.accentRow.classList.contains(UNAVAILABLE_CLASS));

  p.syncCard.children.find((c) => c.hasAttribute("data-availability-note")).querySelector("[data-availability-action]").listeners.click[0]({ preventDefault() {}, stopPropagation() {} });
  assert.equal(actions[0].kind, "install");

  // Idempotent: applying the same answers again adds nothing (the page observer settles).
  const before = p.syncCard.children.length;
  const noteBefore = p.syncCard.children.at(-1);
  applyAvailability(p.root, answers, { t, group: "appearance" });
  assert.equal(p.syncCard.children.length, before);
  assert.equal(p.syncCard.children.at(-1), noteBefore, "an unchanged note is left alone");

  // Applies again (installed, or back online): greying and the controls we disabled are undone.
  applyAvailability(p.root, { ...answers, "feature:sync": { available: true }, "feature:backupSchedule": { available: true } }, { t, group: "appearance" });
  assert.equal(p.syncToggle.disabled, false);
  assert.ok(!p.syncCard.classList.contains(UNAVAILABLE_CLASS));
  assert.ok(!p.syncCard.children.some((c) => c.hasAttribute("data-availability-note")));
  assert.equal(p.backupButton.disabled, false);
  assert.ok(!p.backupButton.nextElementSibling?.hasAttribute?.("data-availability-note"));
});

test("a whole panel that does not apply shows its name, the words and the action", () => {
  const html = unavailablePanelHtml({ label: "File Sync" }, LIVE("Folder sync starts once AppMageOS is installed."), { t: (k) => `T(${k})` });
  assert.match(html, /data-testid="settings-unavailable-panel"/u);
  assert.match(html, /T\(File Sync\)/u);
  assert.match(html, /T\(Folder sync starts once AppMageOS is installed\.\)/u);
  assert.match(html, /data-availability-action/u);
});

test("the shell renders availability in one place, and panels only declare what they need", async () => {
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  const shell = await read("../src/client/components/OsSettingsShell.js");
  assert.match(shell, /panelMeta\.availability\?\.available === false/u, "panel-level answer from getSettingsPanels");
  assert.match(shell, /AvailabilityRpc\.checkMany/u);
  assert.match(shell, /socket\.on\("availability-changed"/u);
  assert.match(shell, /applyAvailability\(/u);
  for (const [file, feature] of [["SyncPanel.js", "fileSync"], ["UpdatesPanel.js", "systemUpdates"], ["UsersPanel.js", "users"], ["MyAccountPanel.js", "accountSecurity"], ["SubsystemsPanel.js", "subsystems"]]) {
    assert.match(await read(`../src/client/components/panels/${file}`), new RegExp(`static\\s+requires\\s*=\\s*\\["feature:${feature}"\\]`, "u"), file);
  }
  assert.match(await read("../src/client/components/panels/BackupPanel.js"), /data-action="create" data-requires="feature:backupSchedule"/u);
  assert.match(await read("../src/client/components/panels/AccountSyncCard.js"), /data-requires="feature:sync"/u);
  assert.match(await read("../src/client/components/panels/StorePublisherNameCard.js"), /data-requires="feature:storePublish"/u);
  // No panel decides availability itself.
  for (const file of ["SyncPanel.js", "BackupPanel.js", "UpdatesPanel.js", "AccountSyncCard.js"]) {
    assert.doesNotMatch(await read(`../src/client/components/panels/${file}`), /installed\.json|environment\??\.media|AvailabilityRpc/u, file);
  }
});

test("the shell shows an unavailable panel instead of loading it, before the admin lock, and greys its sidebar entry", async () => {
  const { ownGlobals } = await import("./helpers/own-globals.js");
  ownGlobals({ window: { addEventListener() {}, removeEventListener() {} } });
  const { OsSettingsShell } = await import("../src/client/components/OsSettingsShell.js");
  const shell = Object.create(OsSettingsShell.prototype);
  const content = { cloneNode: () => content, replaceWith() {}, addEventListener() {}, innerHTML: "", querySelector: () => null };
  const root = { querySelector: (s) => (s === ".settings-content" ? content : null) };
  const answer = LIVE("Accounts added while trying AppMageOS are gone after a restart. Add people once it is installed.");
  Object.assign(shell, {
    activeTab: "users", settings: {}, _settingsLoadId: 0, log: { warn() {} }, t: (k) => k, escapeHtml: (v) => String(v),
    notifyStateChange() {}, setPanelLoading() {}, retirePanel() { this.activePanelInstance = null; },
    rpc: async (method) => assert.fail(`no RPC for an unavailable panel: ${method}`),
    panelsMetadata: [{ id: "users", label: "Users", adminOnly: true, fileName: "UsersPanel.js", availability: answer }],
  });
  await OsSettingsShell.prototype.loadTabSettings.call(shell, root);
  assert.equal(shell.panelLoadState.phase, "unavailable");
  assert.equal(shell.panelLoadState.reason, "live-session");
  assert.match(content.innerHTML, /settings-unavailable-panel/u);
  assert.doesNotMatch(content.innerHTML, /btn-tab-unlock/u, "no point unlocking what does not apply");
  const button = OsSettingsShell.prototype.renderSidebarButton.call(shell, { id: "users", label: "Users", icon: "bi bi-people", availability: answer });
  assert.match(button, /is-unavailable/u);
  assert.match(button, /data-unavailable="live-session"/u);
});
