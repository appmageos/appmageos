// Presentation mode holds back the lock, sleep and notifications: the panel says so while it is on, and one press ends it.
import test from "node:test";
import assert from "node:assert/strict";
import { withSystemApplets } from "../src/client/components/panel/OsDesktopPanel.js";

globalThis.window ??= globalThis;

async function applet(state) {
  const { PresentationApplet } = await import("../src/client/components/applets/PresentationApplet.js");
  const classes = new Set(["hidden"]);
  const a = new PresentationApplet({ panel: {}, appClient: {} });
  Object.assign(a, { state, told: [], t: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => values[name]),
    element: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) }, setAttribute(k, v) { this[k] = v; }, title: "" } });
  a.alertDialog = async (message) => { a.told.push(message); };
  a.rpc = async (method, params) => {
    if (method === "PowerRpc.getState") { if (!a.state) throw new Error("not yet"); return a.state; }
    if (a.fails) throw new Error("refused");
    a.state = { presentation: params.on, presentationMinutesLeft: null };
    return { ok: true };
  };
  return a;
}
const shown = (a) => !a.element.classList.contains("hidden");

test("every panel with a status area has the sign, once", () => {
  const { left, center, right } = withSystemApplets({ left: ["launcher"], center: [], right: ["tray", "clock"] });
  assert.equal([...left, ...center, ...right].filter((id) => id === "presentation").length, 1);
});

test("it is there only while the mode is on, says when it ends, and one press ends it", async () => {
  const a = await applet({ presentation: false, presentationMinutesLeft: null });
  await a.refresh();
  assert.equal(shown(a), false);
  a.state = { presentation: true, presentationMinutesLeft: 118 };
  await a.refresh();
  assert.equal(shown(a), true);
  assert.match(a.element["aria-label"], /Press to end it\. It ends by itself in 118 min/u);
  a.state = { presentation: true, presentationMinutesLeft: null };
  await a.refresh();
  assert.doesNotMatch(a.element.title, /by itself/u, "with a projector its unplugging is the end");
  await a.stop();
  assert.equal(shown(a), false);
});

test("a state that cannot be read hides nothing, and a refused press is said", async () => {
  const a = await applet({ presentation: true, presentationMinutesLeft: 5 });
  await a.refresh();
  a.state = null;
  await a.refresh();
  assert.equal(shown(a), true);
  a.state = { presentation: true, presentationMinutesLeft: 5 };
  a.fails = true;
  await a.stop();
  assert.equal(shown(a), true);
  assert.deepEqual(a.told, ["Presentation mode could not be changed."]);
});
