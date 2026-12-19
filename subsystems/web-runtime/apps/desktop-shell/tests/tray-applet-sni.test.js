// The panel side of the StatusNotifierItem host. Spec: project/docs/architecture/design/ui/
// desktop-shell-integration-architecture.md, "System tray (StatusNotifierItem)". The D-Bus side is
// tests/test_tray_sni_compliance.py.
import test from "node:test";
import assert from "node:assert/strict";
import { TrayApplet } from "../src/client/components/applets/TrayApplet.js";

const layout = [
  { id: 1, type: "standard", label: "Open Inbox", enabled: true, visible: true, toggleType: "", toggleState: -1, children: [] },
  { id: 2, type: "separator", label: "", enabled: true, visible: true, children: [] },
  { id: 3, type: "standard", label: "Do not disturb", enabled: true, visible: true, toggleType: "checkmark", toggleState: 1, children: [] },
  { id: 4, type: "standard", label: "Disabled", enabled: false, visible: true, toggleType: "", toggleState: -1, children: [] },
  { id: 5, type: "standard", label: "Hidden", enabled: true, visible: false, children: [] },
  { id: 6, type: "standard", label: "Accounts", enabled: true, visible: true, childrenDisplay: "submenu", children: [
    { id: 7, type: "standard", label: "Work", enabled: true, visible: true, toggleType: "radio", toggleState: 1, children: [] },
    { id: 8, type: "standard", label: "Home", enabled: true, visible: true, toggleType: "radio", toggleState: 0, shortcut: "<b>x</b>", children: [] },
  ] },
  { id: 10, type: "separator", label: "", enabled: true, visible: true, children: [] },
];

test("a dbusmenu layout becomes desktop menu items: separators, toggles, disabled, hidden, submenu", () => {
  const items = TrayApplet.menuItems(layout, ":1.5/org/ayatana/NotificationItem/x");
  assert.deepEqual(items.map(i => [i.type, i.label, i.checked, i.disabled]), [
    ["action", "Open Inbox", false, false],
    ["divider", undefined, undefined, undefined],
    ["checkbox", "Do not disturb", true, false],
    ["action", "Disabled", false, true],
    ["submenu", "Accounts", undefined, false],
  ]);
  assert.equal(items[0].action, "tray_menu_click");
  assert.equal(items[0].itemId, 1);
  assert.equal(items[0].service, ":1.5/org/ayatana/NotificationItem/x");
  assert.deepEqual(items[4].children.map(i => [i.type, i.label, i.checked, i.itemId]), [["radio", "Work", true, 7], ["radio", "Home", false, 8]]);
  // App-supplied text never reaches the menu's HTML unescaped.
  assert.equal(items[4].children[1].shortcut, "bxb");
});

test("tooltip text prefers the ToolTip, then Title, then Id", () => {
  assert.equal(TrayApplet.tooltipText({ title: "T", tooltip: { title: "Tip", text: "3 new" } }), "Tip\n3 new");
  assert.equal(TrayApplet.tooltipText({ title: "T", tooltip: { title: "", text: "" } }), "T");
  assert.equal(TrayApplet.tooltipText({ id: "x" }), "x");
});

test("Passive items are hidden and NeedsAttention shows the attention icon", () => {
  const made = [];
  const fakeDocument = {
    createElement(tag) {
      const el = { tagName: tag.toUpperCase(), style: {}, dataset: {}, children: [], classList: { add() {} }, setAttribute() {}, addEventListener() {},
        appendChild(child) { this.children.push(child); return child; }, replaceChildren(...c) { this.children = c; } };
      made.push(el);
      return el;
    }
  };
  const previous = globalThis.document;
  globalThis.document = fakeDocument;
  try {
    const applet = Object.create(TrayApplet.prototype);
    applet.panel = { rpc: async () => ({}) };
    applet.appItems = [];
    applet.element = fakeDocument.createElement("div");
    applet.updateTray([
      { service: "a/StatusNotifierItem", status: "Passive", iconName: "p" },
      { service: "b/StatusNotifierItem", status: "NeedsAttention", iconUrl: "data:image/png;base64,AA==", attentionIconName: "dialog-warning", title: "B" },
      { service: "c/StatusNotifierItem", status: "Active", iconUrl: "data:image/png;base64,BB==", title: "C" },
    ]);
    const buttons = applet.element.children;
    assert.deepEqual(buttons.map(b => b.dataset.trayItem), ["b/StatusNotifierItem", "c/StatusNotifierItem"]);
    assert.equal(buttons[0].children[0].src, "/assets/icons?name=dialog-warning");
    assert.equal(buttons[1].children[0].src, "data:image/png;base64,BB==");
  } finally {
    globalThis.document = previous;
  }
});
