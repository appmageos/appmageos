// The real Assistant window on a small page (studio/tests/fixtures/mini-dom.js), with a server a test answers for: a
// test presses what a person presses and reads what a person reads.
import { miniDocument } from "../../../studio/tests/fixtures/mini-dom.js";
import { Logger } from "@appmage/app-sdk";

const settle = async (times = 12) => { for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function completeElements(doc) {
  const proto = Object.getPrototypeOf(doc.body);
  if (proto.insertBefore) return;
  Object.assign(proto, {
    insertBefore(node, before) {
      node.remove();
      const at = before ? this.childNodes.indexOf(before) : -1;
      node.parentElement = this;
      if (at < 0) this.childNodes.push(node); else this.childNodes.splice(at, 0, node);
      return node;
    },
    insertAdjacentHTML(_where, html) { const holder = this.ownerDocument.createElement("span"); holder.innerHTML = html; this.prepend(...holder.childNodes); },
    scrollIntoView() {}, select() {}, setSelectionRange() {},
  });
  for (const [name, step] of [["previousElementSibling", -1], ["nextElementSibling", 1]]) {
    Object.defineProperty(proto, name, { get() { const all = this.parentElement?.children || []; return all[all.indexOf(this) + step] ?? null; } });
  }
  // A press or a key reaches the elements around it too.
  const dispatch = proto.dispatchEvent;
  proto.dispatchEvent = function (event) {
    let stopped = false;
    const stop = event.stopPropagation;
    event.stopPropagation = function () { stopped = true; stop.call(this); };
    Object.defineProperty(event, "target", { configurable: true, value: event.sentTo ||= this });
    for (let el = this; el && !stopped; el = event.bubbles ? el.parentElement : null) dispatch.call(el, event);
    return !event.defaultPrevented;
  };
}

export function key(el, name, extra = {}) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: name, ...extra });
  el.dispatchEvent(event);
  return event;
}

/** Types into the message box as a person does. */
export function type(app, text) {
  const box = app.composer.textarea;
  box.value = text;
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

const memory = () => { const kept = new Map(); return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) }; };

const SETTINGS = { enabled: true, name: "Assistant", assistantAvailable: true, readiness: { chat: true, voice: true }, sttAvailable: true, sttRealtimeAvailable: true, voiceMode: { available: true, missing: [] } };

/**
 * Opens the window. `server(method, params)` answers the calls it knows and returns undefined for the rest.
 * `storage` is the page's localStorage: give the same one to open the window again on the same computer.
 */
export async function openAgent({ server = () => undefined, storage = memory(), launch = null } = {}) {
  const doc = miniDocument();
  completeElements(doc);
  Object.assign(doc, { hasFocus: () => true, hidden: false });
  const saved = {};
  const put = { document: doc, window: Object.assign(new EventTarget(), { Logger, document: doc, location: { search: "", href: "http://local/agent" } }), location: { pathname: "/agent", search: launch ? `?threadId=${launch}` : "", hash: "", href: "http://local/agent" },
    localStorage: storage, requestAnimationFrame: (fn) => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout, getComputedStyle: () => ({ maxBlockSize: "160px", getPropertyValue: () => "" }), Logger,
    confirm: undefined };
  for (const [name, value] of Object.entries(put)) { saved[name] = Object.getOwnPropertyDescriptor(globalThis, name); Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }); }
  const { OsAgentApp } = await import("../../src/client/components/OsAgentApp.js");
  const { OsAppShellBase } = await import("@appmage/app-sdk");

  const calls = [], heard = new Map(), notices = [];
  const socket = { on: (topic, fn) => heard.set(topic, [...(heard.get(topic) || []), fn]), off: (topic, fn) => heard.set(topic, (heard.get(topic) || []).filter((f) => f !== fn)) };
  const patched = { applyStyles() {}, createShell() {}, setMenuModel() {}, registerHotkey() {}, setWindowTitle() {}, async initialize() {} };
  const restore = Object.entries(patched).map(([name, value]) => {
    const own = Object.getOwnPropertyDescriptor(OsAppShellBase.prototype, name);
    Object.defineProperty(OsAppShellBase.prototype, name, { configurable: true, writable: true, value });
    return () => (own ? Object.defineProperty(OsAppShellBase.prototype, name, own) : delete OsAppShellBase.prototype[name]);
  });
  const app = new OsAgentApp({ appClient: null });
  const own = {
    t: (text, vars) => String(text).replace(/\{\{?(\w+)\}?\}/gu, (whole, name) => vars?.[name] ?? whole),
    workspaceHost: doc.body, notify: (text) => notices.push(text),
    launchParameter: () => launch, unsavedWorkChanged() {},
    appClient: { rpcClient: { socket } },
    rpc: async (method, params) => {
      calls.push([method, params]);
      const answer = await server(method, params);
      if (answer !== undefined) return answer;
      if (method === "AiAgentRpc.getAgentSettings") return structuredClone(SETTINGS);
      if (method === "AiAgentRpc.listBackends") return [{ id: "cloud" }];
      if (method === "AiAgentRpc.listThreadPage") return { threads: [], total: 0 };
      if (method === "AiAgentRpc.getHistoryPage") return { messages: [], oldestSeq: null, hasMore: false };
      if (method === "AiAgentRpc.listSubAgents") return { agents: [] };
      if (method === "AiAgentRpc.getActiveTurnStatus") return { status: "idle" };
      return null;
    },
  };
  for (const [name, value] of Object.entries(own)) Object.defineProperty(app, name, { value, writable: true, configurable: true });
  app.initializeCapabilities?.();
  app.markCapabilitiesReady?.();
  await app.initialize();
  await settle();
  return {
    app, doc, calls, notices, storage, settle,
    emit: async (topic, data) => { for (const fn of heard.get(topic) || []) fn(data); await settle(); },
    list: () => app.sidebar.container, conversation: () => app.timeline.container,
    close() {
      app.destroy();
      for (const undo of restore) undo();
      for (const [name, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
    },
  };
}

export { memory, settle };
