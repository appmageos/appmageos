// Full run 7 (2026-12-06): generic fixes for the last failures, each named by the case
// that showed it.
import test from "node:test";
import assert from "node:assert/strict";
import { closeNotAsked } from "../src/server/ai/tools/AgentToolLoop.js";
import { normalizePlacement } from "../src/server/desktop/WindowSlots.js";
import { AgentCatalogue, words } from "../src/server/ai/catalogue/AgentCatalogue.js";

const close = (params) => ({ method: "DesktopWindowRpc.windowAction", params });

test("a window is closed only when the person said so (put the calculator away)", () => {
  assert.match(closeNotAsked("os_rpc_call", close({ app: "calculator", action: "close" }), "put the calculator away"), /minimize/u);
  assert.equal(closeNotAsked("os_rpc_call", close({ app: "calculator", action: "close" }), "close the calculator"), null);
  assert.equal(closeNotAsked("os_rpc_call", close({ app: "files", action: "close" }), "I'm done with files, shut it"), null);
  assert.equal(closeNotAsked("os_rpc_call", close({ app: "calculator", action: "minimize" }), "put the calculator away"), null);
  assert.equal(closeNotAsked("os_rpc_call", close({ app: "x", action: "close" }), "கால்குலேட்டரை மூடு"), null, "other languages: the model's reading stands");
  assert.equal(closeNotAsked("run_shell_command", { command: "x" }, "put it away"), null);
});

test("placement written as models write it is made exact (snap draw to the right)", () => {
  assert.equal(normalizePlacement({ app: "draw", action: "right" }).slot, "right");
  assert.equal(normalizePlacement({ app: "draw", slot: "right_half" }).slot, "right");
  assert.equal(normalizePlacement({ app: "draw", position: "top right" }).slot, "top-right");
  assert.equal(normalizePlacement({ app: "studio", side: "right" }).slot, "right");
  assert.deepEqual(normalizePlacement({ app: "s", rect: { x: 0.4, y: 0, width: 0.5, height: 1 } }).rect.relative, true);
  // Shares that are a slot's are that slot (2026-12-08, g.today.place.media.left-two-thirds).
  assert.equal(normalizePlacement({ app: "s", rect: { x: 0.5, y: 0, width: 0.5, height: 1 } }).slot, "right");
  assert.equal(normalizePlacement({ app: "s", rect: { x: 10, y: 0, width: 800, height: 600 } }).rect.relative, undefined);
  assert.equal("action" in normalizePlacement({ app: "draw", action: "right" }), false);
});

test("British spellings rank like the catalogue's own (minimise the settings window)", async () => {
  assert.deepEqual(words("minimise maximise colour"), words("minimize maximize color"));
  const catalogue = await new AgentCatalogue().load();
  assert.equal(catalogue.find("minimise the settings window", { limit: 1, guides: 0 }).entries[0]?.id, "rpc:DesktopWindowRpc.windowAction");
});

test("descriptions keep their escaped quotes (placeWindow was cut at its first \\\")", async () => {
  const catalogue = await new AgentCatalogue().load();
  assert.match(catalogue.get("rpc:DesktopWindowRpc.placeWindow").description, /slot: left, right/u);
  assert.equal(catalogue.ids().map((id) => catalogue.get(id)).filter((e) => String(e.description || "").endsWith("\\")).length, 0);
});

test("notifications and the calculator are found by how people ask", async () => {
  const catalogue = await new AgentCatalogue().load();
  const first = (q) => catalogue.find(q, { limit: 1, guides: 0 }).entries[0]?.id;
  assert.equal(first("what did the bank notification say?"), "rpc:NotificationRpc.list");
  assert.equal(first("put 18.5 times 4 into the calculator"), "app:org.appmage.Calculator:calculator.evaluate");
  assert.equal(first("use the calculator to do the square root of 144"), "app:org.appmage.Calculator:calculator.evaluate");
});

test("pointing words rank the app in front (show me their roses, with the nursery's site open)", async () => {
  const catalogue = await new AgentCatalogue().load();
  const top = (q, front) => catalogue.find(q, { limit: 2, guides: 0, front }).entries.map((e) => e.id);
  assert.ok(top("show me their roses", "org.appmage.Browser").some((id) => id.startsWith("app:org.appmage.Browser:browser.page")));
  assert.equal(top("are they open on mondays?", "org.appmage.Browser")[0], "app:org.appmage.Browser:browser.page.read");
  assert.equal(top("what is on my clipboard", "org.appmage.Browser")[0], "rpc:ClipboardRpc.read", "no pointing word: unchanged");
});

test("a form is sent only when the person asked to send it (round 5: 'put ferns in the find a plant box')", async () => {
  const { closeNotAsked } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const submit = (text) => ["os_semantic_ui", { kind: "command", id: "browser.page.submit", value: text ? { text } : {} }];
  assert.ok(closeNotAsked(...submit("Find a plant"), "put ferns in the find a plant box"), "typing is not sending");
  assert.ok(closeNotAsked(...submit("find a plant box"), "put ferns in the find a plant box"), "the model may name the field with 'box'");
  assert.ok(closeNotAsked(...submit(), "put ferns in the find a plant box"), "no field named: the box is still only where to type");
  assert.ok(closeNotAsked("os_semantic_ui", { kind: "command", id: "browser.page.click", value: { text: "Search" } }, "put ferns in the find a plant box"), "pressing Search is sending");
  assert.equal(closeNotAsked("os_semantic_ui", { kind: "command", id: "browser.page.click", value: { text: "Search" } }, "search the find a plant box for ferns"), null);
  assert.equal(closeNotAsked("os_semantic_ui", { kind: "command", id: "browser.page.click", value: { text: "Roses" } }, "open roses"), null);
  assert.equal(closeNotAsked(...submit(), "find apple tree on this site"), null);
  assert.equal(closeNotAsked(...submit("Search"), "search this site for tulips"), null);
  assert.ok(closeNotAsked(...submit("q"), "type cats in the search box"), "a search box is a box, not a request");
});

test("'mic off' silences the microphone; micMute keeps naming the mute switch", async () => {
  const { CONTROLS_CLI: controlsPack } = await import("../src/server/ai/commands/cli/controls.js");
  const to = (type, value) => controlsPack.commands.set.to({ type, value }).params;
  assert.deepEqual(to("mic", "off"), { type: "micMute", value: true });
  assert.deepEqual(to("mic", "on"), { type: "micMute", value: false });
  assert.deepEqual(to("sound", "off"), { type: "mute", value: true });
  assert.deepEqual(to("micMute", "on"), { type: "micMute", value: true });
});

test("app commands: a plain value after the id is its value; no value says what is needed", async () => {
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const registry = createCommandRegistry();
  const id = "app:org.appmage.Calculator:calculator.scientific.set";
  const entry = { id, kind: "app", source: "app-command", app: "org.appmage.Calculator", input: { type: "boolean" } };
  registry.catalogue = { load: async () => {}, get: (x) => (x === id ? entry : null), ids: () => [id] };
  assert.deepEqual(registry.entryRef(`${id} true`), { id, inputs: { value: true } });
  assert.deepEqual(registry.entryRef(`${id} 40`), { id, inputs: { value: 40 } });
  assert.deepEqual(registry.entryRef(`${id} "dark mode"`), { id, inputs: { value: "dark mode" } });
  assert.equal(registry.entryRef(`${id} turn it on now`), null, "free text is still not an input");
  const ctx = { appTarget: async () => ({ target: { surface: "app:calculator" } }) };
  const none = await registry.doEntry(id, {}, ctx);
  assert.equal(none.result?.code, "VALUE_REQUIRED");
  const given = await registry.doEntry(`${id} true`, {}, ctx);
  assert.equal(given.ops?.[0]?.args?.value, true);
});

test("moving files into the Trash uses the Trash's own move; other moves are plain", async () => {
  const mod = await import("../src/server/ai/commands/cli/work.js");
  const files = Object.values(mod).find((p) => p?.namespace === "files");
  const to = (dest) => files.commands.move.to({ paths: ["/home/u/Documents/notes.txt"], to: dest });
  assert.equal(to("/home/u/.local/share/Trash/files").ops[0].rpc, "FileManagerRpc.trashPaths");
  assert.equal(to("trash").ops[0].rpc, "FileManagerRpc.trashPaths");
  assert.equal(to("/home/u/Documents/Archive").ops[0].rpc, "FileManagerRpc.renameOrMove");
});

test("the Media app answers to the names people use for it", async () => {
  const fs = await import("node:fs/promises");
  const media = JSON.parse(await fs.readFile(new URL("../../media/app.json", import.meta.url), "utf8"));
  const { appByName } = await import("../src/server/desktop/AppNames.js");
  const studio = JSON.parse(await fs.readFile(new URL("../../studio/app.json", import.meta.url), "utf8"));
  assert.ok(media.aliases.includes("media player"));
  assert.notEqual(appByName([media, studio], "media player")?.id, "org.appmage.Studio");
});

test("a background agent runs on its parent conversation's model when no background-work account exists (medium thinking)", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const set = {};
  const store = {
    setTitle: async () => {},
    getThread: async (id) => (id === "parent" ? { backendId: "gemini-acc", model: "gemini-3.5-flash-lite", thinkingLevel: "low" } : null),
    setThreadModel: async (id, change) => { set[id] = change; },
  };
  const service = Object.create(AIAgentService.prototype);
  service._storeForCurrentUser = () => store;
  await service._prepareSubAgentThread({ childThreadId: "c1", parentThreadId: "parent", name: "a" });
  assert.deepEqual(set.c1, { backendId: "gemini-acc", model: "gemini-3.5-flash-lite", thinkingLevel: "medium" });
  await service._prepareSubAgentThread({ childThreadId: "c2", parentThreadId: "parent", name: "b", backendId: "other", model: "m2" });
  assert.deepEqual(set.c2, { backendId: "other", model: "m2", thinkingLevel: "medium" });
});

test("regression: voice show takes items as objects and infers the kind (they were refused and the call spent)", async () => {
  const { cardArgs } = await import("../src/server/ai/commands/cli/work.js");
  const out = cardArgs({ title: "Shortcuts", items: [{ keys: "Super + Enter", action: "Open Terminal" }, "Alt + Tab"] });
  assert.deepEqual(out, { title: "Shortcuts", kind: "list", items: ["Super + Enter: Open Terminal", "Alt + Tab"] });
  assert.equal(cardArgs({ title: "T", rows: [{ a: 1, b: "x" }] }).kind, "table");
  assert.deepEqual(cardArgs({ title: "T", rows: [{ a: 1, b: "x" }] }).rows, [["1", "x"]]);
});
