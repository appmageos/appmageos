// The sign that a remote session shows this desktop: always there while one is open, honest about who watches, and
// with a way to end it.
import test from "node:test";
import assert from "node:assert/strict";
import { withSystemApplets } from "../src/client/components/panel/OsDesktopPanel.js";
import { question, summary } from "../src/client/components/applets/remoteSignModel.js";

globalThis.window ??= globalThis;
const t = (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const session = (viewer, mode = "shadow", sessionId = "s1") => ({ sessionId, mode, viewer, createdAt: "2026-12-23T01:00:00Z" });

function element() {
  const classes = new Set();
  return {
    classList: { toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); }, contains: (c) => classes.has(c) },
    style: {}, setAttribute(k, v) { this[k] = v; }, title: "", textContent: "",
  };
}

async function applet({ answer = true, fail = false } = {}) {
  const { RemoteSessionApplet } = await import("../src/client/components/applets/RemoteSessionApplet.js");
  const a = new RemoteSessionApplet({ panel: {}, appClient: {} });
  Object.assign(a, { element: element(), icon: element(), t, asked: [], told: [], ended: [] });
  a.confirmDialog = async (message, options) => { a.asked.push({ message, ...options }); return answer; };
  a.alertDialog = async (message) => { a.told.push(message); };
  a.rpc = async (method, params) => {
    if (method === "RemoteSignRpc.getSessions") return { sessions: a.sessions.filter((s) => !a.ended.includes(s.sessionId)) };
    if (fail) throw new Error("refused");
    a.ended.push(params.sessionId);
    return { ok: true };
  };
  return a;
}

test("every panel with a status area has it", () => {
  const { left, center, right } = withSystemApplets({ left: ["launcher"], center: [], right: ["tray", "clock"] });
  assert.equal([...left, ...center, ...right].filter((id) => id === "remotesession").length, 1);
});

test("it has a solid ground of its own over any window, and every colour it uses exists in the theme", async () => {
  const { RemoteSessionSign } = await import("../src/client/components/overlays/RemoteSessionSign.js");
  const { readFile } = await import("node:fs/promises");
  const assets = new URL("../../system-ui-server/src/client/assets/", import.meta.url);
  const theme = (await Promise.all(["themes.css", "framework-tokens.css"].map((name) => readFile(new URL(name, assets), "utf8")))).join("\n");
  const defined = new Set([...theme.matchAll(/(--[a-z0-9-]+)\s*:/gu)].map((m) => m[1]));
  const used = [...RemoteSessionSign.styles.matchAll(/var\((--[a-z0-9-]+)\)/gu)].map((m) => m[1]);
  assert.ok(used.length > 3);
  assert.deepEqual(used.filter((name) => !defined.has(name)), []);
  assert.match(RemoteSessionSign.styles, /background: var\(--os-surface-raised\)/u);
  // The panel's own rule for a pointed-at button is see-through and !important.
  assert.match(RemoteSessionSign.styles, /\.os-remote-sign \.os-panel-remote-session:hover \{ background: [^;]*, var\(--os-surface-raised\) !important; \}/u);
});

test("somebody watches, nobody does, and not known read differently", () => {
  assert.match(summary([session("yes")], t), /watching this screen/);
  assert.match(summary([session("no")], t), /nobody is watching/);
  assert.equal(summary([session(null)], t), "This screen is shared with another device");
  assert.equal(summary([session("maybe")], t), "This screen is shared with another device");
  assert.doesNotMatch(summary([session("no", "input")], t), /nobody/, "input-only: another device may use it at any time");
  assert.match(summary([session("no"), session("yes", "input")], t), /controls this computer/, "the one in use comes first");
  assert.equal(summary([], t), "");
});

test("the panel shows it while a session is open, and marks one that is watched", async () => {
  const a = await applet();
  a.apply([]);
  assert.equal(a.element.classList.contains("hidden"), true);
  a.apply([session("no")]);
  assert.equal(a.element.classList.contains("hidden"), false);
  assert.equal(a.element.classList.contains("watched"), false);
  a.apply([session("yes")]);
  assert.equal(a.element.classList.contains("watched"), true);
  assert.match(a.element["aria-label"], /watching/);
});

test("the button ends the session after a question; keeping it open ends nothing", async () => {
  const a = await applet();
  a.apply([session("yes")]);
  await a.ask();
  assert.equal(a.asked[0].labels.primary, "End session");
  assert.deepEqual(a.ended, ["s1"]);
  const kept = await applet({ answer: false });
  kept.apply([session("yes")]);
  await kept.ask();
  assert.deepEqual(kept.ended, []);
});

test("several sessions are named and end together; a desktop of its own warns about its programs", async () => {
  const a = await applet();
  a.apply([session("no"), session("yes", "virtual", "s2")]);
  await a.ask();
  assert.equal(a.asked[0].labels.primary, "End all sessions");
  assert.match(a.asked[0].message, /• This screen is shared.*\n• Your remote desktop/);
  assert.match(a.asked[0].message, /closes the programs/);
  assert.deepEqual(a.ended, ["s1", "s2"]);
  assert.doesNotMatch(question([session("yes")], t), /closes the programs/);
});

test("a session that could not be ended is said and stays shown", async () => {
  const a = await applet({ fail: true });
  a.apply([session("yes")]);
  await a.ask();
  assert.match(a.told[0], /could not be ended/);
  assert.equal(a.element.classList.contains("hidden"), false);
});

test("the lock screen has the same words, without a button", async () => {
  const { remoteSignLine } = await import("../src/client/components/applets/remoteSignLine.js");
  const on = {};
  const page = { t, el: element, log: { warn() {} }, socket: { on: (name, fn) => { on[name] = fn; } }, rpc: async () => ({ sessions: [session("yes")] }) };
  const line = remoteSignLine(page);
  assert.equal(line.hidden, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(line.hidden, false);
  assert.match(line.textContent, /watching this screen/);
  on["remote-sign-changed"]({ sessions: [] });
  assert.equal(line.hidden, true);
});

test("the login screen says that it is shown elsewhere and whether it can be controlled, and asks again when it is not known", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { loginSignLine } = await import("../src/client/components/applets/remoteSignLine.js");
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const on = {}, asked = [];
  let answer = null;
  const page = { t, el: element, log: { warn() {} }, socket: { on: (name, fn) => { on[name] = fn; } }, rpc: async (method) => { asked.push(method); if (!answer) throw new Error("not known"); return answer; } };
  const line = loginSignLine(page);
  await settle();
  assert.equal(line.hidden, true, "not known: nothing is claimed");
  answer = { showing: true, kind: "control" };
  context.mock.timers.tick(5000);
  await settle();
  assert.equal(line.textContent, "This screen is shared with another device, which can also control it");
  answer = null;
  on.connect();
  await settle();
  assert.equal(line.hidden, false, "not known is not none");
  on["remote-login-sign-changed"]({ showing: true, kind: "view" });
  assert.equal(line.textContent, "This screen is shared with another device");
  on["remote-login-sign-changed"]({ showing: false, kind: null });
  assert.equal(line.hidden, true);
  assert.deepEqual([...new Set(asked)], ["RemoteSignRpc.getLoginSign"], "never the sessions themselves");
  assert.equal(on["remote-sign-changed"], undefined);
});

test("the small surface says that a session is open at once, also when its first question fails", async () => {
  const { RemoteSessionSign } = await import("../src/client/components/overlays/RemoteSessionSign.js");
  const a = new RemoteSessionSign({ appClient: {} });
  const made = [];
  const node = () => { const e = element(); e.classList.remove = (c) => e.classList.toggle(c, false); e.append = () => {}; e.addEventListener = () => {}; made.push(e); return e; };
  let answer = null;
  Object.assign(a, { t, el: node, applyStyles() {}, rpc: async () => { if (!answer) throw new Error("not known"); return answer; } });
  await a.render();
  await new Promise(setImmediate);
  assert.equal(a.element.classList.contains("hidden"), false);
  assert.equal(a.element["aria-label"], "Remote session");
  answer = { sessions: [session("yes")] };
  assert.equal(await a.refresh(), true);
  assert.match(a.element.title, /watching/);
  a._componentDisposed = true;
  clearTimeout(a._retry);
});
