// Addresses are for display state only; what an app is opened to do comes from the server, once
// (app-spec.md, "Launch addresses and launch tickets").
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import { TerminalPanel } from "../src/client/components/terminal/TerminalPanel.js";

const app = (id, extra) => ({ id: `org.appmage.${id}`, name: id, launchMode: "component", launchPolicy: "shared", route: `/${id.toLowerCase()}`, ...extra });
const APPS = [app("Terminal", { contextKey: "tab" }), app("Files", { contextKey: "filePath" }), app("Mail", { contextKey: "to" }), app("OpenWith", { contextKey: "filePath" }),
  app("Studio", { contextKey: "project" }), app("Phone", { contextKey: "url" }), app("Settings", { contextKey: "tab" }), app("Agent", { contextKey: "threadId" })];

function registry() {
  const emitted = [];
  const service = Object.create(DesktopAppRegistryService.prototype);
  service.getApps = async () => APPS;
  service.appServer = { getService: async () => null, io: { emit: (name, payload) => emitted.push([name, payload]) } };
  service.resolveAppRoute = route => new URL(route, "http://localhost:7070").href;
  service.residentWindows = () => ({ hiddenWindow: () => null });
  service.planWorkspaceLaunch = async () => ({ action: "open" });
  service.frontWindowExcept = async () => null;
  service.noteRecentFile = () => {};
  Object.defineProperty(service, "log", { value: { info() {}, warn() {}, debug() {} } });
  return { service, emitted };
}

test("what an app opens or does is never in its address, and is delivered once to its own window", async () => {
  const { service, emitted } = registry();
  const command = JSON.stringify({ command: "echo marker" });
  for (const [id, options, intent] of [
    ["Terminal", { tab: command }, { tab: command }],
    ["Terminal", { tab: JSON.stringify({ cwd: "/home/u" }) }, { tab: JSON.stringify({ cwd: "/home/u" }) }],
    ["Files", { filePath: "/home/u/a.txt" }, { file: "/home/u/a.txt" }],
    ["OpenWith", { filePath: "/home/u/a.txt", tab: "default" }, { file: "/home/u/a.txt", tab: "default" }],
    ["Mail", { to: "a@example.org" }, { to: "a@example.org" }],
    ["Studio", { project: "demo" }, { project: "demo" }],
    ["Phone", { url: "tel:100" }, { url: "tel:100" }],
  ]) {
    const { url, windowInstanceId } = await service.launchApp(`org.appmage.${id}`, options);
    const query = new URL(url).searchParams;
    for (const name of [...Object.keys(intent), ...Object.keys(options)]) assert.equal(query.has(name), false, `${id}: ${name} is not in the address`);
    const ticket = query.get("launchTicket");
    assert.match(ticket, /^[\w-]{43}$/u, id);
    assert.equal(emitted.findLast(([name]) => name === "desktop-launch-app")[1].url, url);
    assert.deepEqual(service.redeemLaunchTicket({ ticket, windowInstanceId }), { appId: `org.appmage.${id}`, intent });
    assert.throws(() => service.redeemLaunchTicket({ ticket, windowInstanceId }), { code: "NOT_FOUND" }, "once");
  }
});

test("a page of an app stays in the address, readable and without a ticket", async () => {
  const { service } = registry();
  for (const [id, options, name, value] of [["Settings", { tab: "display" }, "tab", "display"], ["Agent", { threadId: "t-1" }, "threadId", "t-1"]]) {
    const query = new URL((await service.launchApp(`org.appmage.${id}`, options)).url).searchParams;
    assert.equal(query.get(name), value);
    assert.equal(query.has("launchTicket"), false);
  }
});

test("a ticket is for one window, one use and a short time", async () => {
  const { LaunchTickets, LAUNCH_TICKET_TTL_MS } = await import("../src/server/desktop/LaunchTickets.js");
  let now = 1000;
  const tickets = new LaunchTickets({ now: () => now });
  const issue = () => tickets.issue({ appId: "a", windowInstanceId: "w1", intent: { file: "/x" } });
  const other = issue();
  assert.equal(tickets.redeem({ ticket: other, windowInstanceId: "w2" }), null);
  assert.equal(tickets.redeem({ ticket: other, windowInstanceId: "w1" }), null, "spent by the first attempt");
  const late = issue();
  now += LAUNCH_TICKET_TTL_MS;
  assert.equal(tickets.redeem({ ticket: late, windowInstanceId: "w1" }), null);
  const first = issue();
  for (let i = 0; i < 500; i += 1) issue();
  assert.equal(tickets.redeem({ ticket: first, windowInstanceId: "w1" }), null, "bounded");
  assert.ok(tickets.tickets.size <= 128);
});

test("Terminal acts on the server's launch intent and never on its address", async () => {
  const saved = globalThis.location;
  try {
    for (const tab of [{ command: "echo marker" }, { box: { id: "b" } }, { cwd: "/tmp" }]) {
      globalThis.location = { search: `?windowInstanceId=w&startup=new&tab=${encodeURIComponent(JSON.stringify(tab))}` };
      const opened = [];
      const panel = Object.create(TerminalPanel.prototype);
      Object.assign(panel, { config: {}, settings: {}, appClient: { launchIntent: {} }, surfaceComponent: { prepare: async () => {} }, newTab: async (options = {}) => { opened.push(options); } });
      await panel.restoreOrCreate();
      assert.deepEqual(opened, [{}], "a plain new tab");
      panel.appClient.launchIntent = { tab: JSON.stringify(tab) };
      await panel.restoreOrCreate();
      assert.deepEqual(opened[1], tab);
    }
  } finally { globalThis.location = saved; }
});

test("a page receives its intent before the app starts, and a reload does not repeat it", async () => {
  const { receiveLaunchIntent, displayParameter } = await import("../src/client/core/LaunchParameters.js");
  const { LaunchTickets } = await import("../src/server/desktop/LaunchTickets.js");
  const calls = [], replaced = [];
  const ticket = new LaunchTickets().issue({ appId: "a", windowInstanceId: "w1", intent: {} });
  const location = new URL(`http://localhost:7070/terminal?windowInstanceId=w1&startup=new&launchTicket=${ticket}`);
  const history = { state: null, replaceState: (_state, _title, url) => replaced.push(String(url)) };
  const intent = await receiveLaunchIntent({ location, history, call: async (method, params) => { calls.push([method, params]); return { intent: { tab: "x" } }; } });
  assert.deepEqual({ ...intent }, { tab: "x" });
  assert.deepEqual(calls, [["DesktopAppRegistryRpc.redeemLaunchTicket", { ticket, windowInstanceId: "w1" }]]);
  assert.deepEqual(replaced, ["http://localhost:7070/terminal?windowInstanceId=w1&startup=new"]);
  assert.throws(() => displayParameter("file", "?file=/etc/passwd"), /launch intent/);
  assert.equal(displayParameter("tab", `?tab=${encodeURIComponent('{"command":"x"}')}`), null);
  assert.equal(displayParameter("tab", "?tab=catalog/flatpak/app/org.example.App"), "catalog/flatpak/app/org.example.App");
});

const pageOf = (ticket) => new URL(`http://localhost:7070/files?windowInstanceId=w1&launchTicket=${ticket}`);

test("every ticket the server makes is delivered, whatever character it starts with", async () => {
  const { receiveLaunchIntent, displayParameter } = await import("../src/client/core/LaunchParameters.js");
  const { LaunchTickets } = await import("../src/server/desktop/LaunchTickets.js");
  const tickets = new LaunchTickets();
  const firsts = new Set();
  for (let i = 0; i < 2000; i += 1) {
    const ticket = tickets.issue({ appId: "a", windowInstanceId: "w1", intent: { file: `/f${i}` } });
    firsts.add(ticket[0]);
    const intent = await receiveLaunchIntent({ location: pageOf(ticket), history: null, call: async (_method, params) => tickets.redeem(params) });
    assert.deepEqual({ ...intent }, { file: `/f${i}` }, ticket);
  }
  assert.ok(firsts.has("-") && firsts.has("_"), "both awkward first characters were tried");
  for (const wrong of ["a".repeat(42), "a".repeat(44), `${"a".repeat(42)}%`, `${"a".repeat(42)}/`]) {
    assert.equal(displayParameter("launchTicket", `?launchTicket=${encodeURIComponent(wrong)}`), null, wrong);
  }
});

test("a session that is not answering is asked again; what cannot be had is said, never dropped", async () => {
  const { receiveLaunchIntent, LAUNCH_INTENT_WAIT_MS } = await import("../src/client/core/LaunchParameters.js");
  const { LAUNCH_TICKET_TTL_MS } = await import("../src/server/desktop/LaunchTickets.js");
  assert.ok(LAUNCH_INTENT_WAIT_MS * 2 < LAUNCH_TICKET_TTL_MS, "well inside the ticket's lifetime");
  const run = async (call) => {
    let clock = 0, told = 0, attempts = 0;
    const replaced = [], history = { state: null, replaceState: (_s, _t, url) => replaced.push(String(url)) };
    const intent = await receiveLaunchIntent({ location: pageOf("a".repeat(43)), history, now: () => clock, sleep: async (ms) => { clock += ms; }, onUnavailable: () => { told += 1; },
      call: async (...request) => { attempts += 1; assert.equal(request[3].silent, true); assert.equal(replaced.length, 0, "the address keeps its ticket until there is an answer"); return call(attempts); } });
    assert.deepEqual(replaced, ["http://localhost:7070/files?windowInstanceId=w1"]);
    return { intent: { ...intent }, told, attempts, clock };
  };
  const lost = () => { throw Object.assign(new Error("connection lost"), { code: "TRANSPORT_DISCONNECTED", retryable: true }); };
  const back = await run((attempt) => (attempt < 4 ? lost() : { intent: { file: "/a" } }));
  assert.deepEqual([back.intent, back.told, back.attempts], [{ file: "/a" }, 0, 4]);
  const never = await run(lost);
  assert.deepEqual([never.intent, never.told], [{}, 1]);
  assert.ok(never.clock <= LAUNCH_INTENT_WAIT_MS && never.attempts < 30, "bounded");
  const spent = await run(() => { throw Object.assign(new Error("gone"), { code: "NOT_FOUND" }); });
  assert.deepEqual([spent.intent, spent.told, spent.attempts], [{}, 1, 1]);
  const client = await readFile(new URL("../src/client/core/ApplicationClient.js", import.meta.url), "utf8");
  const said = /onUnavailable: \(\) => \{ this\.notifier\.warn\(this\.tx\.t\("([^"]+)"\)/u.exec(client)?.[1];
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(await readFile(new URL(`../src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    assert.ok(words[said], `${language}: ${said}`);
  }
});

test("the commands that open a file hand it to the session, not to an address", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "launch-commands-"));
  try {
    const bin = new URL("../../../../../mkosi.extra/usr/bin/", import.meta.url);
    await writeFile(path.join(dir, "os-cfg"), `#!/bin/sh\nprintf '%s\\n' "$@"\n`);
    await chmod(path.join(dir, "os-cfg"), 0o755);
    const file = path.join(dir, "a & b.txt");
    await writeFile(file, "x");
    for (const [name, id] of [["draw", "Draw"], ["text-editor", "TextEditor"], ["office", "Office"], ["photos", "Photos"], ["media", "Media"]]) {
      const source = await readFile(new URL(`appmage-${name}`, bin), "utf8");
      assert.doesNotMatch(source, /[?&]file=/u, name);
      const script = path.join(dir, name);
      await writeFile(script, source.replace("/usr/bin/os-cfg", path.join(dir, "os-cfg")));
      const { stdout } = await promisify(execFile)("bash", [script, file]);
      const args = stdout.trim().split("\n");
      assert.deepEqual(args.slice(0, 4), ["rpc", "call", "DesktopAppRegistryRpc.launchApp", "--params-base64"]);
      assert.deepEqual(JSON.parse(Buffer.from(args[4], "base64").toString()), { id: `org.appmage.${id}`, filePath: file });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
