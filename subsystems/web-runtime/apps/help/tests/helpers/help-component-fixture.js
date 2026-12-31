import { OsHelpApp } from "../../src/client/components/OsHelpApp.js";

/** Help without a page: its commands and state, with the methods answered by `answers` and the places it draws in recorded. */
export function helpComponent(answers = {}) {
  const saved = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  const calls = [], shown = [];
  let app;
  try { app = new OsHelpApp({}); } finally { Object.assign(globalThis, saved); }
  app.rpc = async (method, params) => { calls.push([method, params]); return typeof answers[method] === "function" ? answers[method](params) : answers[method]; };
  app.guide = { scrollTop: 0, busy() {}, show: async (guide, at) => { shown.push([guide.reference, at.scrollTop]); app.guide.scrollTop = at.scrollTop; return at.section || null; }, failed: () => shown.push("failed") };
  app.list = { showApps: () => {}, showFound: () => {}, failed: (text) => shown.push(text) };
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  return { app, calls, shown, run: (id, input = {}) => app.applicationContract.execute(id, input),
    destroy() { const prior = globalThis.document; globalThis.document = { removeEventListener() {} }; try { app.destroy(); } finally { globalThis.document = prior; } } };
}
