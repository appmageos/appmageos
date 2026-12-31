// One page of a running Chrome, driven over its debugging address.
/** @returns {Promise<{send: Function, evaluate: Function, key: Function, type: Function, click: Function, close: Function}>} */
export async function openPage(page, devtools) {
  const target = await (await fetch(`${devtools}/json/new?${encodeURIComponent(page)}`, { method: "PUT" })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(resolve => { socket.onopen = resolve; });
  const waiting = new Map();
  let last = 0;
  socket.onmessage = event => { const message = JSON.parse(event.data); waiting.get(message.id)?.(message); waiting.delete(message.id); };
  const send = (method, params = {}) => new Promise(resolve => { waiting.set(++last, resolve); socket.send(JSON.stringify({ id: last, method, params })); });
  const evaluate = async (run, ...args) => {
    const { result } = await send("Runtime.evaluate", { expression: `(async()=>JSON.stringify(await (${run})(...${JSON.stringify(args)})) ?? "null")()`, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return JSON.parse(result.result.value);
  };
  const CODES = { Enter: 13, Tab: 9, Escape: 27, Delete: 46, F2: 113, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
  const key = async (name, { ctrl = false, commands } = {}) => {
    const letter = name.length === 1, text = name === "Enter" ? "\r" : letter && !ctrl ? name : undefined;
    const event = { key: name, code: letter ? `Key${name.toUpperCase()}` : name, windowsVirtualKeyCode: CODES[name] ?? name.toUpperCase().charCodeAt(0), modifiers: ctrl ? 2 : 0 };
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...(text ? { text } : {}), ...(commands ? { commands } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  };
  const type = async text => { for (const letter of text) await key(letter); };
  const click = async (x, y) => { for (const kind of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type: kind, x, y, button: "left", clickCount: 1 }); };
  await send("Page.bringToFront");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (let tries = 0; tries < 300 && !await evaluate(() => Boolean(document.getElementById("host"))).catch(() => false); tries += 1) await new Promise(resolve => setTimeout(resolve, 100));
  return { send, evaluate, key, type, click, close: async () => { await fetch(`${devtools}/json/close/${target.id}`).catch(() => {}); socket.close(); } };
}

/** Runs in the page: the real app with the real file service, ready to open files. `keep`: with what an earlier page stored; `file`: started with this file. */
export const startOffice = async ({ keep = false, file = null } = {}) => {
  if (!keep) {
    localStorage.clear();
    await new Promise(resolve => { const request = indexedDB.deleteDatabase("appmage-office-recovery"); request.onsuccess = request.onerror = request.onblocked = resolve; });
  }
  window.Logger ||= (await import("@appmage/app-sdk")).Logger;
  const { OsOfficeApp } = await import("/app-packages/office/src/client/components/OsOfficeApp.js");
  const call = async (method, params) => { const reply = await (await fetch("/rpc", { method: "POST", body: JSON.stringify({ method, params }) })).json(); if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error); return reply.result; };
  const app = window.app = new OsOfficeApp({ appClient: { rpcClient: { call, socket: { on() {}, off() {} } }, setSharedData() {}, t: text => text } });
  Object.assign(app, { createManagedComponent: async () => ({ destroy() {} }), registerStandardTabsHotkeys() {}, registerHotkey: () => () => {}, showDialog: async () => "cancel", alertDialog: async () => {} });
  if (file) Object.defineProperty(app, "launchIntent", { value: { ...app.launchIntent, file } });
  await app.initialize();
  document.getElementById("host").append(app.container);
  const sleep = window.sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  window.until = async (check, limit = 120000) => { for (const end = Date.now() + limit; Date.now() < end; await sleep(50)) { try { const value = await check(); if (value) return value; } catch { /* not there yet */ } } throw new Error(`Timed out: ${check}`); };
};
