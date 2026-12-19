import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserToolbar, browserProfileColor } from "../src/client/components/OsBrowserToolbar.js";
import { OsBrowserOmnibox } from "../src/client/components/OsBrowserOmnibox.js";
import { BrowserLoginKey } from "../src/client/BrowserLoginKey.js";

// Toolbar profile chip and omnibox password key. Synthetic profiles and sites only.
const nodes = node => [node, ...(node.children || []).flatMap(nodes)];
const byClass = (root, name) => nodes(root).find(el => String(el.className || "").split(" ").includes(name));
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const toolbar = async (component, profile) => {
  const bar = await component.initializeChild(new OsBrowserToolbar({ bus: component.bus, profile }));
  await bar.render();
  return bar;
};

test("profile chip shows the profile's name and colour, and collapses to the avatar at narrow width", async () => withBrowser(async ({ component }) => {
  const id = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const bar = await toolbar(component, { id, name: "Peer 3" });
  const chip = bar.profileChip;
  assert.ok(bar.actionsGroup.children.includes(chip), "the chip sits in the toolbar's trailing group");
  assert.equal(byClass(chip, "oba-profile-name").textContent, "Peer 3");
  assert.equal(byClass(chip, "oba-profile-avatar").textContent, "P");
  assert.equal(chip.getAttribute("aria-label"), "Profile: Peer 3");
  assert.equal(chip.getAttribute("aria-haspopup"), "menu");
  assert.equal(bar.container.dataset.profileTint, "true", "a non-default profile tints the toolbar");
  assert.notEqual(browserProfileColor(id), browserProfileColor("default"));
  assert.equal(browserProfileColor(id), browserProfileColor(id), "the colour is stable for a profile");
  assert.equal(chip.dataset.compact, "false");
  bar.setProfileCompact(true);
  assert.equal(chip.dataset.compact, "true");

  let requested = 0;
  bar.on("profile-menu-requested", ({ anchorEl }) => { requested++; assert.equal(anchorEl, chip); });
  chip.click();
  assert.equal(requested, 1);
}));

test("Default profile gets the accent avatar without a tint; private windows get no chip", async () => withBrowser(async ({ component }) => {
  const bar = await toolbar(component, { id: "default", name: "Default" });
  assert.equal(bar.container.dataset.profileTint, undefined);
  assert.equal(browserProfileColor("default"), "var(--os-accent, #3b82f6)");
  const plain = await toolbar(component, null);
  assert.equal(plain.profileChip, undefined);
  assert.equal(byClass(plain.container, "oba-profile-chip"), undefined);
}));

test("password key is hidden with no form or saved login, shown with one, and a click asks for suggestions once", async () => withBrowser(async ({ component }) => {
  const tab = (await component.newBrowserTab({ url: "https://login.example/" })).result;
  document.addEventListener = () => {};
  const omnibox = component.omniboxComponent = await component.initializeChild(new OsBrowserOmnibox({ bus: component.bus }));
  await omnibox.render();
  omnibox.setActiveTab(tab.id);
  const saved = new Map([["https://login.example", 1], ["https://empty.example", 0]]);
  component.passwordManager.list = async origin => ({ success: true, items: Array.from({ length: saved.get(origin) || 0 }, (_, i) => ({ id: "x" + i })) });
  let calls = 0;
  component.logins.requestSuggestions = () => { calls++; };
  const key = new BrowserLoginKey(component);
  const button = omnibox.btnLoginKey;
  assert.equal(button.hidden, true, "no login form: no key");
  assert.equal(button.getAttribute("aria-label"), "Saved passwords");

  component.bus.emit("tab:autofill-requested", { tabId: tab.id, origin: "https://login.example", documentId: "d1" });
  await settle();
  assert.equal(button.hidden, false, "a form with a saved login shows the key");
  assert.equal(button.getAttribute("aria-disabled"), "false");
  assert.equal(button.dataset.saved, "true");
  assert.match(button.title, /Alt\+Down/);

  button.click();
  assert.equal(calls, 1);

  component.bus.emit("tab:autofill-requested", { tabId: tab.id, origin: "https://login.example", documentId: "d1", invalidated: true });
  assert.equal(button.hidden, true, "the form went away");

  component.tabs.find(item => item.id === tab.id).url = "https://empty.example/";
  component.bus.emit("tab:autofill-requested", { tabId: tab.id, origin: "https://empty.example", documentId: "d2" });
  await settle();
  assert.equal(button.hidden, false);
  assert.equal(button.getAttribute("aria-disabled"), "true", "no saved login: shown but disabled");
  assert.equal(button.title, "No saved passwords for this site");
  button.click();
  assert.equal(calls, 1, "a disabled key does not ask for suggestions");

  component.bus.emit("tab:url", { tabId: tab.id, url: "https://elsewhere.example/" });
  assert.equal(button.hidden, true, "navigating away forgets the form");
  key.destroy();
}));
