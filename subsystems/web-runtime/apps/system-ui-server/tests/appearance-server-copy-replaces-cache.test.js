// Switching style drops the person's last panel icon colour on the server, but the
// client merged the server's appearance group into its cached copy, so the dropped iconAccent
// survived and Ubuntu's panel icons stayed Orion purple. The server's group replaces the cache.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
restoreGlobalsAfter(["CustomEvent", "document", "localStorage", "window"], after);

function fakeDom() {
  const props = new Map();
  const style = { setProperty(n, v) { props.set(n, String(v)); }, removeProperty(n) { props.delete(n); }, getPropertyValue(n) { return props.get(n) || ""; }, get length() { return props.size; } };
  const root = { dataset: {}, style: new Proxy(style, { get: (t, k) => (typeof k === "string" && /^\d+$/u.test(k) ? [...props.keys()][Number(k)] : t[k]) }) };
  const store = new Map();
  globalThis.document = { documentElement: root };
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, Logger: null };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  return { props };
}

const { props } = fakeDom();
const { AppearanceManager } = await import("../src/client/core/AppearanceManager.js");

function socket() {
  const handlers = {};
  return { connected: false, on(name, fn) { handlers[name] = fn; }, fire(name, data) { handlers[name](data); } };
}

test("a style switch from the server drops the icon colour the cache still had", () => {
  const io = socket();
  const manager = new AppearanceManager({ appClient: { socket: io } });
  manager.initSocketListeners();
  io.fire("SETTINGS_CHANGED", { name: "appearance", settings: { themeId: "orion", theme: "dark", accent: "#7c3aed", iconAccent: "#C084FC" } });
  assert.equal(manager.current.iconAccent, "#C084FC");
  io.fire("SETTINGS_CHANGED", { name: "appearance", settings: { themeId: "yaru-ubuntu", theme: "dark", accent: "#e95420", themeTokens: { tokens: { dark: { "--os-icon-accent-default": "#ffffff" } } } } });
  assert.equal(manager.current.iconAccent, undefined, "the dropped icon colour is gone");
  assert.equal(manager.current.accent, "#e95420");
  assert.notEqual(props.get("--os-icon-accent")?.toLowerCase(), "#c084fc");
});

test("a partial local apply still keeps the rest of the appearance", () => {
  const manager = new AppearanceManager({ appClient: null });
  manager.apply({ themeId: "orion", theme: "dark", iconAccent: "#C084FC" }, { persist: false, emit: false });
  manager.apply({ theme: "light" }, { persist: false, emit: false });
  assert.equal(manager.current.iconAccent, "#C084FC");
  assert.equal(manager.current.theme, "light");
});
