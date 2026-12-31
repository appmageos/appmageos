// The small display after a volume, microphone or brightness key.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { LEVEL_DISPLAY_STYLES, LevelDisplay, levelView } from "../src/client/components/overlays/LevelDisplay.js";

test("each level has its sign and words", () => {
  assert.deepEqual(levelView({ kind: "brightness", percent: 55 }), { icon: "bi-brightness-high-fill", percent: 55, text: "55%", said: "Brightness 55%" });
  assert.equal(levelView({ kind: "volume", percent: 120 }).percent, 100, "the bar ends at its end");
  assert.equal(levelView({ kind: "volume", percent: 120 }).text, "120%");
  assert.deepEqual(levelView({ kind: "mute", percent: 40, muted: true }), { icon: "bi-volume-mute-fill", percent: 40, text: "Muted", said: "Muted" });
  assert.equal(levelView({ kind: "mute", percent: 40, muted: false }).said, "Volume 40%");
  assert.deepEqual([levelView({ kind: "micMute", muted: true }).text, levelView({ kind: "micMute", muted: false }).text], ["Microphone off", "Microphone on"]);
  assert.deepEqual(levelView({ kind: "brightness", unavailable: true }), { icon: "bi-brightness-high-fill", percent: null, text: "This screen's brightness can't be changed here", said: "This screen's brightness can't be changed here" });
});

function page() {
  const element = () => ({ style: {}, attributes: {}, children: [], className: "", textContent: "",
    classList: { set: new Set(), add(name) { this.set.add(name); }, remove(name) { this.set.delete(name); }, contains(name) { return this.set.has(name); } },
    setAttribute(name, value) { this.attributes[name] = value; }, appendChild(child) { this.children.push(child); }, remove() { this.removed = true; } });
  return { createElement: element, documentElement: { lang: "en" }, root: element() };
}

test("one display for a held key; it goes by itself, and the voice says the last level once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const before = globalThis.document, doc = globalThis.document = page();
  t.after(() => { globalThis.document = before; });
  const handlers = {}, moved = [];
  const display = new LevelDisplay({ mountRoot: doc.root, moveTo: (output) => moved.push(output),
    socket: { on: (name, fn) => { handlers[name] = fn; }, off: (name) => { delete handlers[name]; } } });
  const press = (level) => handlers["system-controls-changed"]({ type: "volume", level });
  handlers["system-controls-changed"]({ type: "volume", value: 30 });
  assert.equal(display.layer.classList.contains("is-shown"), false, "a slider in Quick Settings shows its own level");
  for (const percent of [45, 50, 55]) { press({ kind: "volume", percent, output: "HDMI-A-1" }); t.mock.timers.tick(100); }
  assert.equal(doc.root.children.length, 1);
  assert.deepEqual([display.text.textContent, display.fill.style.inlineSize, moved.length, display.said.textContent], ["55%", "55%", 3, ""]);
  t.mock.timers.tick(300);
  assert.equal(display.said.textContent, "Volume 55%");
  assert.equal(display.said.attributes.role, "status");
  t.mock.timers.tick(1200);
  assert.equal(display.layer.classList.contains("is-shown"), false);
  display.dispose();
  assert.deepEqual([doc.root.children[0].removed, Object.keys(handlers)], [true, []]);
});

test("it takes no pointer, no keyboard, and follows reduced motion", async () => {
  assert.match(LEVEL_DISPLAY_STYLES, /\.os-level \{[^}]*pointer-events: none/u);
  assert.match(LEVEL_DISPLAY_STYLES, /prefers-reduced-motion: reduce\) \{ \.os-level, \.os-level-fill \{ transition: none/u);
  assert.match(LEVEL_DISPLAY_STYLES, /data-reduced-motion="true"\] \.os-level/u);
  const overlay = await readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  assert.match(overlay, /this\.levelDisplay = new LevelDisplay\(/u);
  assert.match(overlay, /this\.levelDisplay\?\.dispose\(\)/u);
});
