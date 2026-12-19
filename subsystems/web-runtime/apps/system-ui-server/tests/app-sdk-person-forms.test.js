// s08 on the default VM (2026-12-09): a person adding a subscription in an app the Assistant had just made got
// "input.monthlyCost: a number": a form naming a backend command had no schema in the window, so its number fields went
// to the backend as text. Typing "15.49" into the number field through the UI controller also left "49" (the partial
// "15." read back as ""). Both tests fail on the code before the fix.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

// The SDK shell imports "/app-sdk/app" (the URL an app page uses); map it to the real file (as app-compliance does).
const APP_URL = new URL("../../../packages/app-sdk/src/client/app.js", import.meta.url);
if (globalThis.Bun) {
  const { mock } = await import("bun:test");
  const real = await import(fileURLToPath(APP_URL));
  mock.module("/app-sdk/app", () => real);
} else {
  register(`data:text/javascript,${encodeURIComponent(`
const APP = ${JSON.stringify(APP_URL.href)};
export async function resolve(specifier, context, next) {
  if (specifier === "/app-sdk/app") return { shortCircuit: true, url: APP };
  return next(specifier, context);
}`)}`);
}

test("a form's number fields reach a command as numbers (a backend command has no schema in the window)", async () => {
  const sdk = await import("../../../packages/app-sdk/src/client/app-shell.js");
  const fields = [{ name: "service", type: "text", value: "Netflix" }, { name: "monthlyCost", type: "number", value: "15.49" },
    { name: "renewalDate", type: "date", value: "2026-12-12" }, { name: "seats", type: "number", value: "" }, { name: "notes", type: "text", value: "" }];
  const prev = globalThis.FormData;
  globalThis.FormData = class { constructor(form) { this.form = form; } entries() { return this.form.elements.map((f) => [f.name, f.value])[Symbol.iterator](); } };
  try {
    assert.deepEqual(sdk.formValues({ elements: fields }), { service: "Netflix", monthlyCost: 15.49, renewalDate: "2026-12-12", seats: "", notes: "" });
  } finally { globalThis.FormData = prev; }
});

test("typing a decimal into a number field through the UI controller keeps every character", async () => {
  // A number input sanitises a value that is not a valid number (a partial "15.") to "".
  const field = { tagName: "INPUT", type: "number", _v: "", attributes: [], classList: [], textContent: "",
    get value() { return this._v; }, set value(v) { this._v = /^-?\d+(\.\d+)?$/u.test(String(v)) || v === "" ? String(v) : ""; },
    focus() {}, dispatchEvent() { return true; }, closest() { return null; }, getRootNode() { return null; },
    getBoundingClientRect() { return { x: 0, y: 0, width: 100, height: 20 }; }, scrollIntoView() {} };
  const prev = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle, InputEvent: globalThis.InputEvent, window: globalThis.window };
  globalThis.document = { querySelector: () => field, querySelectorAll: () => [], activeElement: null };
  // A page always has a window; the controller reports its size with each element (ui-controller.js elementState).
  globalThis.window = { innerWidth: 1280, innerHeight: 800 };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block" });
  globalThis.InputEvent ??= class extends Event { constructor(t, o = {}) { super(t, o); this.data = o.data; } };
  try {
    const { runStep } = await import("../../../packages/app-sdk/src/client/ui-controller.js");
    await runStep({ action: "type", selector: "input", value: "15.49", delayMs: 1 }, "showcase");
    assert.equal(field.value, "15.49");
  } finally {
    globalThis.document = prev.document; globalThis.getComputedStyle = prev.getComputedStyle;
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
  }
});
