// 2026-12-07 corpus run: voice turns lost their inputs and their two actions
// (g.pair.*, g.snap.*), tasks went to whichever project was active or nowhere (g.proj.*), and a
// goodbye claimed a change nothing made (g.proj.status-invoice-done).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as directTools from "../src/server/ai/tools/DirectTools.js";
import { AgentToolLoop, invalidCall } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import * as turnHints from "../src/server/ai/TurnHints.js";
import { placeWindow } from "../src/server/desktop/WindowPlacement.js";
import WindowPlaces from "../src/server/desktop/WindowPlaces.js";
import ProjectsRpc from "../src/server/rpc/ProjectsRpc.js.transpiled.mjs";
import DesktopAppRegistryRpc from "../src/server/rpc/DesktopAppRegistryRpc.js.transpiled.mjs";
import ProjectWorkspaceService from "../src/server/services/ProjectWorkspaceService.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import * as agentSources from "../../../../../scripts/lib/agent-sources.mjs";

// Namespace imports: run against the code before these fixes, each test fails on its own.
const { resolveDirect } = directTools;
const osCallInputs = (...a) => directTools.osCallInputs(...a);
const kindMentions = (...a) => turnHints.kindMentions(...a);
const expressionAt = (...a) => agentSources.expressionAt(...a);
const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));

// --- A: the os call's inputs, wherever the model put them ---------------------------------------

test("an os call's inputs reach the entry: a JSON string, keys beside cmd, or wrapped in params", async () => {
  const commands = { resolve: async (call) => ({ ops: [{ tool: "os_rpc_call", args: { method: "DesktopAppRegistryRpc.launchApp", params: call.args } }], command: "do" }) };
  const cmd = "do rpc:DesktopAppRegistryRpc.launchApp";
  for (const call of [
    { cmd, args: "{\"app\":\"files\"}" },
    { cmd, args: "{app: 'files'}" },
    { cmd, app: "files" },
    { cmd, params: { app: "files" } },
    { cmd, args: { params: { app: "files" } } },
    { cmd, args: { arguments: { app: "files" } } },
  ]) {
    const out = await resolveDirect("os", call, { commands });
    assert.deepEqual(out.ops[0].args.params, { app: "files" }, JSON.stringify(call));
  }
  // `input` is a real input (taskCreate's), never unwrapped; a plain call is passed through as is.
  assert.deepEqual(osCallInputs({ cmd, args: { input: { title: "x" } } }).args, { input: { title: "x" } });
  const plain = { cmd, args: { app: "files" } };
  assert.equal(osCallInputs(plain), plain);
  assert.deepEqual(osCallInputs({ cmd, view: { limit: 3 }, app: "x" }), { cmd, view: { limit: 3 }, args: { app: "x" } });
});

test("a call the method refused for its inputs, or with nothing to act on, ran nothing", () => {
  // placeWindow's "Say where" comes from the method itself (dispatched), launchApp's from a throw.
  assert.equal(invalidCall({ ok: false, dispatched: true, code: "INVALID_INPUT", error: "Say where: slot ..." }), true);
  assert.equal(invalidCall({ ok: false, code: "INVALID_INPUT", error: "Say which app" }), true);
  assert.equal(invalidCall({ ok: false, dispatched: true, code: "NO_WINDOW", error: "settings has no open window." }), true);
  assert.equal(invalidCall({ ok: false, dispatched: true, code: "NOT_CONFIRMED" }), false, "it may have moved");
  assert.equal(invalidCall({ ok: false, outcomeUnknown: true, code: "INVALID_INPUT" }), false);
  assert.equal(invalidCall({ ok: true, code: "INVALID_INPUT" }), false);
});

function voiceLoop(responses) {
  const seen = [];
  let call = 0;
  const inference = { chat: async (provider, model, messages) => { seen.push([...messages]); return responses[Math.min(call++, responses.length - 1)]; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.toolRegistry.sandbox = false;
  loop.policyByThread.set("t1", { mode: "assisted", profile: DEFAULT });
  const turn = (text) => loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voice-calls-")), voiceMode: true }, text);
  return { loop, seen, turn };
}
const osCall = (args, id) => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name: "os", arguments: JSON.stringify(args) } }] } });
const done = { message: { role: "assistant", content: "ok" } };
const toolReply = (messages) => JSON.parse(messages.at(-1).content);

test("regression: a voice turn's call refused for its inputs leaves both actions for the request", async () => {
  // g.snap.draw.left: placeWindow {} ("Say where"), and the real snap was then refused by the budget.
  const { loop, seen, turn } = voiceLoop([osCall({ cmd: "wallpaper change" }, "a"), osCall({ cmd: "wallpaper change" }, "b"), osCall({ cmd: "wallpaper change" }, "c"), done]);
  loop._rpcRisk = new Map([["WallpaperRpc.changeDesktopWallpaper", { risk: "local-write" }]]);
  let n = 0;
  loop.toolRegistry._osRpcCall = async ({ method }) => (n++ === 0
    ? { ok: false, method, dispatched: true, code: "INVALID_INPUT", error: "Say where" }
    : { ok: true, method, dispatched: true, verified: false, result: { ok: true } });
  await turn("snap draw to the left");
  for (const i of [1, 2, 3]) assert.ok(!toolReply(seen[i]).refused, `call ${i} runs`);
});

test("regression: a goodbye that claims a change nothing made does not end the call", async () => {
  const goodbye = "Great, I've noted that the invoice task is complete.";
  const { seen, turn } = voiceLoop([osCall({ cmd: "voice end", args: { goodbye } }, "a"), done]);
  await turn("the invoice task is complete");
  const reply = toolReply(seen[1]);
  assert.equal(reply.refused, true);
  assert.match(reply.reason, /\[Check\].*not done/su);
});

// --- A: placing or tiling an app that is not open opens it there -------------------------------

const workarea = { x: 0, y: 40, width: 1536, height: 824 };
const quick = { settleMs: 0, sleep: async () => {} };
function desktop(open = {}) {
  let nextId = 10;
  const views = new Map(Object.entries(open).map(([appId, g]) => [appId, { id: nextId++, appId, title: `${appId} - AppMageOS - ${appId}`, toplevel: true, ...g }]));
  const compositor = {
    async listViews() { return [...views.values()]; },
    async call(method, data = {}) {
      if (method === "appmage/set-view-geometry") {
        const v = [...views.values()].find((w) => w.id === data.id);
        if (!data.query) Object.assign(v, { x: data.x, y: data.y, width: data.width, height: data.height });
        return { id: v.id, x: v.x, y: v.y, width: v.width, height: v.height, workarea };
      }
      return { result: "ok" };
    },
  };
  const windows = {
    async listWindows() { return [...views.values()].map((v) => ({ id: `tl-${v.id}`, appId: v.appId, title: v.title })); },
    async performWindowAction() { return { ok: true }; },
  };
  const launched = [];
  const places = new WindowPlaces({
    compositor: async () => compositor, windows, settings: async () => ({ async getSettings() { return {}; }, async saveSettings() {} }),
    launch: async (appId) => {
      launched.push(appId);
      const at = await places.launchPlacement(appId);
      const r = at ? { x: Math.round(workarea.x + at.x * workarea.width), y: Math.round(workarea.y + at.y * workarea.height), width: Math.round(at.width * workarea.width), height: Math.round(at.height * workarea.height) } : { x: 400, y: 200, width: 700, height: 500 };
      views.set(appId, { id: nextId++, appId, title: `${appId} - AppMageOS - ${appId}`, toplevel: true, ...r });
    },
    appByName: (name) => ({ settings: { id: "org.appmage.Settings" } })[name] || null,
    sleep: async () => {}, placeOptions: quick,
  });
  return { places, views, launched, windows, compositor };
}

test("regression: putting an app that is not open on the right half opens it there, in one call", async () => {
  const d = desktop();
  assert.equal((await placeWindow(d.windows, d.compositor, { app: "settings", slot: "right" }, quick)).code, "NO_WINDOW", "placeWindow alone needs the window");
  const r = await d.places.place({ app: "settings", side: "right" });
  assert.deepEqual([r.ok, r.opened, r.geometry], [true, true, { x: 768, y: 40, width: 768, height: 824 }]);
  assert.deepEqual(d.launched, ["org.appmage.Settings"]);
  // Inputs are checked first: nothing opens for a call that does not say where.
  assert.equal((await desktop().places.place({ app: "settings" })).code, "INVALID_INPUT");
  const tiled = await desktop({ a: { x: 1, y: 50, width: 300, height: 300 } }).places.tile({ apps: ["a", "settings"] });
  assert.deepEqual([tiled.ok, tiled.tiled], [true, ["a", "org.appmage.Settings"]]);
});

test("launchApp opens several apps in one call, and a call naming none says what to give", async () => {
  const opened = [];
  const rpc = new DesktopAppRegistryRpc(null, { getService: async () => ({ launchApp: async (id) => (id === "nope" ? { success: false, error: "No such app" } : (opened.push(id), { success: true })) }) });
  const both = await rpc.launchApp({ apps: ["files", "text editor"] });
  assert.deepEqual([both.success, both.launched, opened], [true, ["files", "text editor"], ["files", "text editor"]]);
  const part = await rpc.launchApp({ apps: ["photos", "nope"] });
  assert.deepEqual([part.success, part.failed.map((f) => f.app)], [false, ["nope"]]);
  await assert.rejects(rpc.launchApp({}), (error) => error.code === "INVALID_INPUT" && /Say which app/u.test(error.message));
});

// --- B: the person's own to-do list --------------------------------------------------------------

test("regression: a task with no project goes on the person's to-do list, not the active project; lists span projects", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "projects-own-list-"));
  const service = new ProjectWorkspaceService({}, { storage: { dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") } });
  const rpc = new ProjectsRpc(null, { getService: async () => service });
  try {
    await service.store.ensureDefaultProject();
    // Making a theme made its creation project the active one (2026-12-07).
    await service.createManagedProject({ id: "theme-ghost-test", title: "Ghost Test" });
    assert.equal((await service.listWorkspaces()).activeProject, "theme-ghost-test");
    const created = await rpc.taskCreate({ input: { title: "Order printer ink" } });
    assert.equal(created.ok, true, JSON.stringify(created.error));
    assert.deepEqual((await service.listTasks("default")).map((t) => t.metadata.title), ["Order printer ink"]);
    await service.createTask("theme-ghost-test", { title: "Send the March invoice", status: "in-progress" });
    const all = await rpc.taskList({});
    assert.equal(all.ok, true, JSON.stringify(all.error));
    assert.deepEqual(all.data.items.map((t) => [t.projectId, t.metadata.title]), [["default", "Order printer ink"], ["theme-ghost-test", "Send the March invoice"]]);
    const found = await rpc.taskSearch({ query: "invoice" });
    assert.deepEqual(found.data.map((t) => t.projectId), ["theme-ghost-test"]);
    const moved = await rpc.taskMove({ taskId: all.data.items[0].metadata.id, status: "done" });
    assert.equal(moved.ok, true, JSON.stringify(moved.error));
  } finally {
    await service.destroy();
  }
});

test("a thing named by part of its name and its kind is looked up by that kind", async () => {
  const kinds = ["task", "document", "vm", "video"];
  assert.deepEqual(kindMentions("the invoice task is complete", kinds), [{ words: "invoice", kind: "task" }]);
  assert.deepEqual(kindMentions("make the tax return task high priority", kinds), [{ words: "tax return", kind: "task" }]);
  assert.deepEqual(kindMentions("I need to book the car service, add it to my tasks", kinds), [], "no name before the kind");
  assert.deepEqual(kindMentions("stop my testvm vm", kinds), [{ words: "testvm", kind: "vm" }]);
  const asked = [];
  const search = {
    ownKinds: () => kinds,
    searchOwn: async (q, opts) => {
      asked.push([q, opts.kind || null, Boolean(opts.mention)]);
      return { items: opts.mention ? [] : [{ title: "Send the March invoice", kind: "task", app: "Projects", id: "corpus-invoice", project: "default", status: "in-progress", actions: ["rpc:ProjectsRpc.taskMove"] }] };
    },
  };
  const named = await AIAgentService.prototype._namedThings.call({ appServer: { getService: async () => search }, log }, "the invoice task is complete");
  assert.match(named, /\[Named here\] Send the March invoice: task in Projects, project default, id corpus-invoice/u);
  assert.deepEqual(asked, [["the invoice task is complete", null, true], ["invoice", "task", false]]);
});

// --- the catalogue: an RPC's inputs are its schema, not the rest of its decorator ---------------

test("regression: a schema followed by intents and an example is read alone", () => {
  const metadata = `{ permission: "system-only", schema: z.preprocess(normalizePlacement, z.object({ app: z.string().optional(), rect: z.object({ x: z.number() }).optional(), name: z.string().regex(/^[\\w.-]{1,120}$/u).optional(), note: z.string().describe("a, b (c)") })), intents: ["snap it"], example: { app: "files" }, verifies: true }`;
  const at = metadata.indexOf("schema:") + 7;
  const expression = expressionAt(metadata, at).trim();
  assert.ok(expression.startsWith("z.preprocess(") && expression.endsWith("}))"), expression);
  assert.doesNotMatch(expression, /intents|example/u);
  assert.equal(expressionAt("{ schema: z.object({ a: z.string() }) }", 9).trim(), "z.object({ a: z.string() })");
});

// --- Second batch, rows 315-489 of the same run -------------------------------------------------

test("ranking: the named app's own command, \"don't\" as \"not\", and the page in front", async () => {
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const catalogue = await new AgentCatalogue().load();
  const first = (q, options) => catalogue.find(q, { limit: 1, guides: 0, ...options }).entries[0]?.id;
  // g.calc.clear: ClipboardRpc.clear ranked first, and the Calculator's saved state was cleared.
  assert.equal(first("clear the calculator"), "app:org.appmage.Calculator:calculator.clear");
  // g.ctl.dnd-on1: the Assistant's own notify settings ranked first.
  assert.equal(first("don't disturb me for a while"), "rpc:NotificationRpc.setDndEnabled");
  assert.equal(first("don't notify me while I'm in the assistant"), "rpc:AiAgentRpc.setNotifySettings");
  // g.web.ask1 / g.web.link5: with the Browser in front, "this shop" and "the tools page" are the page.
  const front = "org.appmage.Browser";
  assert.equal(first("when is this shop open?", { front }), "app:org.appmage.Browser:browser.page.read");
  assert.equal(first("I want to see the tools page", { front }), "app:org.appmage.Browser:browser.page.follow-link");
});

test("claim check: a change that changed nothing, a level other than the one said, keys from memory", async () => {
  const claims = await import("../src/server/ai/tools/ClaimCheck.js");
  const rpc = (inner) => claims.recordOf("do setting:accessibility.colorFilter", "local-write", { ok: true, dispatched: true, verified: false, result: inner });
  // g.ctl.night-off2: the colour filter was already off; night light stayed on.
  assert.ok(claims.claimCheck("I've turned off the screen color filter.", [rpc({ ok: true, verified: true, changed: false })], { said: "make the screen colours normal again" }));
  assert.equal(claims.claimCheck("The colour filter was already off.", [rpc({ ok: true, verified: true, changed: false })], { said: "x" }), null);
  // g.ctl.volume-25: "volume 25" set 50.
  const volume = (to) => claims.recordOf("controls set", "local-write", { ok: true, dispatched: true, verified: false, result: { ok: true, verified: true, type: "volume", from: 90, to, asked: to } });
  assert.match(claims.claimCheck("Volume is now at fifty percent.", [volume(50)], { said: "volume 25" })?.reason || "", /set 50.*said 25/u);
  assert.equal(claims.claimCheck("Volume is now at 25 percent.", [volume(25)], { said: "volume 25" }), null);
  assert.equal(claims.claimCheck("Volume is up to 60.", [volume(60)], { said: "volume up 10" }), null);
  // g.keys.capture_window: "Alt, Super and S" with nothing read; Alt+Print is the binding.
  assert.ok(claims.claimCheck("Press Alt, Super, and S to screenshot just the current window.", [], { said: "how do I screenshot just the window" }));
  const read = claims.recordOf("do rpc:OSConfigurationRpc.listShortcuts", "read", { ok: true, dispatched: true, verified: false, result: { ok: true } });
  assert.equal(claims.claimCheck("Press Alt and Print.", [read], { said: "how do I screenshot just the window" }), null);
});

test("an app command under the wrong source runs; an unknown command offers the catalogue's entries", async () => {
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const registry = createCommandRegistry();
  registry.catalogue = await new AgentCatalogue().load();
  // g.web.site1: "do rpc:browser.navigate" was UNKNOWN_ENTRY; the turn launched the Browser and fetched.
  assert.deepEqual(registry.entryRef('rpc:browser.navigate{"url":"youtube.com"}'), { id: "app:org.appmage.Browser:browser.navigate", inputs: { url: "youtube.com" } });
  assert.equal(registry.entryRef("rpc:ProjectsRpc.projectList"), null);
  // g.proj.doc3/doc5: "projects list" offered "files list", and ~/Projects was listed.
  const unknown = registry._unknown("projects list", ["*"]);
  assert.equal(unknown.code, "UNKNOWN_COMMAND");
  assert.equal(unknown.didYouMean[0], "do rpc:ProjectsRpc.workspaceList");
});

test("launchApp: a web address as the file is the page; a file with no app opens in its default app", async () => {
  const calls = [];
  const service = {
    launchApp: async (id, options) => (calls.push(["launch", id, options.url, options.filePath]), { success: true }),
    openUrl: async (url) => (calls.push(["url", url]), { success: true }),
    openFile: async (file) => (calls.push(["file", file]), { success: true }),
  };
  const rpc = new DesktopAppRegistryRpc(null, { getService: async () => service });
  await rpc.launchApp({ appId: "org.appmage.Browser", filePath: "https://www.openstreetmap.org" });
  await rpc.launchApp({ path: "/home/u/Documents/garden/tools.html" });
  assert.deepEqual(calls, [["launch", "org.appmage.Browser", "https://www.openstreetmap.org", null], ["file", "/home/u/Documents/garden/tools.html"]]);
});
