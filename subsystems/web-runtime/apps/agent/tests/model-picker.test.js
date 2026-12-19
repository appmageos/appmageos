// The shared model picker (OsModelPicker, Settings' AI routes): models grouped by account,
// each with only the thinking levels it supports. The Assistant's own box is AgentControlBox
// (tests/control-box.test.js).
import { test, expect } from "bun:test";
import { modelDisplayName, modelPickerView, pickValue } from "@appmage/app-sdk/model-picker";

const groups = [
  { id: "appmage-cloud", providerId: "appmage-cloud", label: "AppMage Cloud (demo.user@example.com)", relation: "machine", models: [
    { id: "appmage-gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite", note: "Fast, low-cost", tier: "fast", weight: 0.5, thinkingLevels: ["default", "low", "medium", "high"] },
    { id: "appmage-gemini-4-hydrogen", name: "Gemini 4 Hydrogen", note: "Low-cost Gemini 4", tier: "strong", weight: 1, thinkingLevels: ["default", "low", "medium", "high"] },
  ] },
  { id: "g", providerId: "gemini", label: "Google Gemini (key acc1)", models: [
    { id: "gemini-3.5-flash-lite", thinkingLevels: ["default", "low", "medium", "high"] },
  ] },
  { id: "o", providerId: "openai", label: "OpenAI", unavailable: { reason: "Out of credit" }, models: [{ id: "gpt-5.5", thinkingLevels: ["default", "low", "medium", "high", "max"] }] },
  { id: "local", providerId: "local-ai-engine", label: "On this computer", local: true, models: [{ id: "qwen3-8b", thinkingLevels: ["default"] }] },
  { id: "empty", label: "Nothing", models: [] },
];

test("readable model names", () => {
  expect(modelDisplayName("gemini-3.5-flash-lite")).toBe("Gemini 3.5 Flash Lite");
  expect(modelDisplayName("gpt-5.5")).toBe("GPT-5.5");
  expect(modelDisplayName("gpt-6.1-terra")).toBe("GPT-6.1 Terra");
  expect(modelDisplayName("qwen3-8b")).toBe("Qwen3 8B");
});

test("groups by account; the label names the model, its level and the account", () => {
  const view = modelPickerView({ groups, value: { backendId: "appmage-cloud", model: "appmage-gemini-3.5-flash-lite", thinkingLevel: "low" } });
  expect(view.groups.map((g) => g.id)).toEqual(["appmage-cloud", "g", "o", "local"]); // accounts without models are left out
  expect(view.label).toBe("Gemini 3.5 Flash Lite · Low");
  expect(view.account).toBe("AppMage Cloud (demo.user@example.com)");
  expect(view.groups[0].relation).toBe("This computer's account");
  const active = view.groups[0].models.find((m) => m.active);
  expect(active.id).toBe("appmage-gemini-3.5-flash-lite");
  expect(active.levels.map((l) => l.id)).toEqual(["default", "low", "medium", "high"]);
  expect(active.levels.find((l) => l.active).id).toBe("low");
  // The same model on the person's own key is a different choice, not marked current.
  expect(view.groups[1].models[0].active).toBe(false);
  expect(view.groups[0].models[0].note).toBe("Fast, low-cost · 0.5× units");
});

test("each model offers only its own thinking levels", () => {
  const view = modelPickerView({ groups, value: { backendId: "local", model: "qwen3-8b" } });
  expect(view.label).toBe("Qwen3 8B");
  expect(view.groups.find((g) => g.id === "local").models[0].levels).toEqual([]);
  expect(view.groups.find((g) => g.id === "o").models[0].levels.map((l) => l.id)).toEqual(["default", "low", "medium", "high", "max"]);
  // A fixed scale (background work) narrows every model's levels to it.
  const narrowed = modelPickerView({ groups, value: null, allowedLevels: ["low", "medium", "high"] });
  expect(narrowed.groups.find((g) => g.id === "o").models[0].levels.map((l) => l.id)).toEqual(["low", "medium", "high"]);
});

test("picking a level chip picks that model and level; a model row keeps a level it supports", () => {
  const input = { groups, value: { backendId: "g", model: "gemini-3.5-flash-lite", thinkingLevel: "high" } };
  const view = modelPickerView(input);
  expect(pickValue(view, "appmage-cloud", "appmage-gemini-4-hydrogen", "medium", input)).toEqual({ backendId: "appmage-cloud", providerId: "appmage-cloud", model: "appmage-gemini-4-hydrogen", thinkingLevel: "medium" });
  expect(pickValue(view, "appmage-cloud", "appmage-gemini-4-hydrogen", null, input).thinkingLevel).toBe("high");
  expect(pickValue(view, "local", "qwen3-8b", null, input).thinkingLevel).toBe("default");
});

test("a thread on the default names what it runs on now", () => {
  const view = modelPickerView({ groups, value: null, auto: { backendId: "appmage-cloud", model: "appmage-gemini-3.5-flash-lite" }, defaultOption: { label: "Default" } });
  expect(view.defaultOption.active).toBe(true);
  expect(view.label).toBe("Default — Gemini 3.5 Flash Lite");
  expect(view.account).toBe("AppMage Cloud (demo.user@example.com)");
});

test("an account out of credit stays listed, its models unavailable with the reason", () => {
  const view = modelPickerView({ groups, value: null });
  const openai = view.groups.find((g) => g.id === "o");
  expect(openai.unavailable).toBe("Out of credit");
  expect(openai.models.every((m) => m.disabled)).toBe(true);
  expect(modelPickerView({ groups, value: { backendId: "o", model: "gpt-5.5" } }).unavailable).toBe("Out of credit");
});

test("search narrows by model, note or account", () => {
  const many = [{ id: "x", label: "Many", models: Array.from({ length: 9 }, (_, i) => ({ id: `m-${i}`, thinkingLevels: ["default"] })) }, ...groups];
  expect(modelPickerView({ groups: many }).searchable).toBe(true);
  const view = modelPickerView({ groups: many, query: "demo.user" });
  expect(view.groups.map((g) => g.id)).toEqual(["appmage-cloud"]);
  expect(modelPickerView({ groups: many, query: "zzz" }).empty).toBe(true);
});

// WebKitGTK sends no pointerdown on the click that activates its window (seen live 2026-12-08 with a
// real uinput click): the picker also closes on a mousedown outside.
test("an open picker closes on a mousedown outside, not only on pointerdown", async () => {
  const listeners = [];
  const saved = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { addEventListener: (type, fn, capture) => listeners.push([type, fn, capture]), removeEventListener: (type, fn) => { const i = listeners.findIndex((l) => l[0] === type && l[1] === fn); if (i >= 0) listeners.splice(i, 1); } };
  globalThis.window = globalThis.window || globalThis;
  try {
    const { OsModelPicker } = await import("@appmage/app-sdk/model-picker");
    const picker = Object.create(OsModelPicker.prototype);
    Object.assign(picker, { input: { groups, value: null, query: "" }, translate: (k) => k, search: null,
      trigger: { disabled: false, setAttribute() {}, focus() {} },
      element: { classList: { add() {}, remove() {} }, contains: () => false },
      pop: { hidden: true, contains: () => false, querySelector: () => null },
      _renderList() {}, _place() {} });
    picker._onOutside = (e) => { if (picker.isOpen() && !picker.element.contains(e.target) && !picker.pop.contains(e.target)) picker.close(); };
    picker._onViewport = () => {};
    picker.open();
    expect(picker.isOpen()).toBe(true);
    const down = listeners.find((l) => l[0] === "mousedown");
    expect(down).toBeTruthy();
    down[1]({ target: {} });
    expect(picker.isOpen()).toBe(false);
    expect(listeners.some((l) => l[0] === "mousedown")).toBe(false);
  } finally {
    globalThis.document = saved.document;
    globalThis.window = saved.window;
  }
});
