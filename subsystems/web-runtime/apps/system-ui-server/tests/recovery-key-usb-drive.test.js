// The recovery key screen offers "Save to a USB drive" when its caller can save to one
// (the installer: appmage-installerd writes the key it holds with the plan). The screen lists the
// drives, saves to the chosen one and says where the file went, or the caller's own sentence.
import test from "node:test";
import assert from "node:assert/strict";
import { openRecoveryKeyReveal } from "../src/client/components/OsRecoveryKeyReveal.js";

const KEY = "cbfhrcvn-hdbrjjgf-ldglbvfe-dfjtbhul-ihtvcrdr-lhlbgjlj-ntgkuvtu-gcdthufe";

function element(extra = {}) {
  const listeners = {};
  return { listeners, disabled: false, checked: false, hidden: false, textContent: "",
    addEventListener(type, fn) { listeners[type] = fn; }, focus() {}, remove() {}, setAttribute() {}, appendChild() {}, ...extra };
}

/** A shadow root whose elements keep their listeners; the drives panel parses its own buttons. */
function fakeDom(t) {
  const old = globalThis.document;
  let html = "";
  const elements = new Map();
  const panelButtons = new Map();
  const panel = element();
  let panelHtml = "";
  const button = (key, extra = {}) => panelButtons.get(key) || panelButtons.set(key, element(extra)).get(key);
  Object.defineProperty(panel, "innerHTML", {
    set(value) { panelHtml = value; panelButtons.clear(); },
    get() { return panelHtml; },
  });
  panel.querySelector = sel => (sel === '[data-act="drives-refresh"]' && panelHtml.includes("drives-refresh") ? button("refresh") : null);
  panel.querySelectorAll = sel => (sel === "[data-drive]"
    ? [...panelHtml.matchAll(/data-drive="(\d+)"/g)].map(([, i]) => button(i, { dataset: { drive: i } }))
    : [...panelButtons.values()]);
  const root = { addEventListener() {},
    set innerHTML(value) { html = value; }, get innerHTML() { return html; },
    querySelector(sel) {
      if (sel === ".drives") return html.includes('class="drives"') ? panel : null;
      const act = /data-act="([a-z-]+)"/.exec(sel)?.[1];
      if (act && !html.includes(`data-act="${act}"`)) return null;
      if (!elements.has(sel)) elements.set(sel, element());
      return elements.get(sel);
    },
    querySelectorAll: () => [], activeElement: null, appendChild() {},
  };
  globalThis.document = {
    activeElement: null, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {},
    createElement: () => ({ ...element(), attachShadow: () => root }),
  };
  t.after(() => { globalThis.document = old; });
  return { html: () => html, el: sel => root.querySelector(sel), panel };
}

const tr = (key, values = {}) => key.replace(/\{(\w+)\}/g, (m, name) => (name in values ? String(values[name]) : m));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("with a drives option the screen offers Save to a USB drive; without one it does not", t => {
  const dom = fakeDom(t);
  openRecoveryKeyReveal({ key: KEY, title: "Your recovery key", inMemory: true, drives: { list: async () => [], save: async () => ({}) } });
  assert.match(dom.html(), /data-act="drives"[^>]*>Save to a USB drive</);
  assert.match(dom.html(), /data-testid="recovery-key-drives" hidden/);
  const other = fakeDom(t);
  openRecoveryKeyReveal({ key: KEY, title: "Your recovery key" });
  assert.doesNotMatch(other.html(), /data-act="drives"/);
});

test("choosing a drive saves there and says which drive and file", async t => {
  const dom = fakeDom(t);
  const saved = [];
  openRecoveryKeyReveal({ key: KEY, t: tr, title: "Your recovery key", inMemory: true, drives: {
    list: async () => [{ device: "/dev/sdb1", name: "KEYS" }],
    save: async device => { saved.push(device); return { ok: true, drive: "KEYS", fileName: "appmageos-recovery-key-pc.txt", released: true }; },
  } });
  dom.el('[data-act="drives"]').listeners.click();
  await tick();
  assert.equal(dom.panel.hidden, false);
  assert.match(dom.panel.innerHTML, /data-drive="0" data-i18n-skip>KEYS</);
  dom.panel.querySelectorAll("[data-drive]")[0].listeners.click();
  await tick();
  assert.deepEqual(saved, ["/dev/sdb1"], "only the device goes to the caller; the key stays with whoever holds it");
  assert.equal(dom.el(".status").textContent, "Saved to KEYS as appmageos-recovery-key-pc.txt. Keep the drive away from this computer.");
});

test("no drive plugged in says what to do; a failed save shows the caller's sentence", async t => {
  const dom = fakeDom(t);
  let drives = [];
  openRecoveryKeyReveal({ key: KEY, title: "Your recovery key", drives: {
    list: async () => drives,
    save: async () => ({ error: "The key could not be saved to that drive." }),
  } });
  dom.el('[data-act="drives"]').listeners.click();
  await tick();
  assert.match(dom.panel.innerHTML, /Plug in a USB drive, then select Refresh\. The USB stick AppMageOS is running from can&#39;t be used\./);
  drives = [{ device: "/dev/sdc1", name: "Stick" }];
  dom.panel.querySelector('[data-act="drives-refresh"]').listeners.click();
  await tick();
  dom.panel.querySelectorAll("[data-drive]")[0].listeners.click();
  await tick();
  assert.equal(dom.el(".status").textContent, "The key could not be saved to that drive.");
});
