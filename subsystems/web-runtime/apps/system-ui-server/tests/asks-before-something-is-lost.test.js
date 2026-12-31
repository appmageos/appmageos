// The same operation asks when it would lose what the person had, and only then (permissions/Loses.js).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { lossProblems, catalogueFields } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { losesSomething } from "../src/server/permissions/Loses.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { AgentInstalledDiscovery } from "../src/server/ai/tools/AgentInstalledDiscovery.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const home = await mkdtemp(path.join(os.tmpdir(), "loses-"));
test.after(() => rm(home, { recursive: true, force: true }));
await writeFile(path.join(home, "letter.txt"), "Dear all");
await writeFile(path.join(home, "empty.txt"), "");

const made = (prototype, fields) => Object.defineProperties(Object.create(prototype), Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { value, writable: true }])));
const catalogue = await new AgentCatalogue({ installed: null }).load();
const toolRegistry = made(AgentToolRegistry.prototype, { log: quiet, discovery: new AgentInstalledDiscovery({ contractsRoot: path.resolve(import.meta.dirname, "../../../../../project/agent-contracts/generated") }) });
const loop = made(AgentToolLoop.prototype, { log: quiet, commands: { catalogue }, toolRegistry });
const rpc = async (method, params) => (await loop._riskClass("os_rpc_call", { method, params }, { homeDir: home })).risk;
const app = async (appId, id, value) => (await loop._riskClass("os_semantic_ui", { kind: "command", id, target: { appId }, value }, { homeDir: home })).risk;

test("writing over a file with content asks; a new or empty file is an ordinary change", async () => {
  const content = "Dear friends";
  assert.equal(await rpc("FileManagerRpc.writeFile", { filePath: path.join(home, "letter.txt"), content }), "destructive");
  assert.equal(await rpc("FileManagerRpc.writeFile", { filePath: "~/letter.txt", content }), "destructive", "the person's home as they write it");
  assert.equal(await rpc("FileManagerRpc.writeFile", { filePath: path.join(home, "new.txt"), content }), "local-write");
  assert.equal(await rpc("FileManagerRpc.writeFile", { filePath: path.join(home, "empty.txt"), content }), "local-write");
  const verified = { filePath: path.join(home, "letter.txt"), contentBase64: "", expectedSha256: "" };
  assert.equal(await rpc("FileManagerRpc.writeFileVerified", verified), "destructive");
  assert.equal(await rpc("FileManagerRpc.writeFileVerified", { ...verified, createOnly: true }), "local-write", "refused by the method when the file is there");
});

test("replacing asks, refusing or keeping both does not", async () => {
  for (const method of ["copyOrMove", "renameOrMove", "restorePaths", "extractArchive", "compressPaths"]) {
    assert.equal(await rpc(`FileManagerRpc.${method}`, { onConflict: "replace" }), "destructive", method);
    assert.equal(await rpc(`FileManagerRpc.${method}`, {}), "local-write", method);
  }
  assert.equal(await rpc("CaptureRpc.trimRecording", { path: "/v.mp4", startSeconds: 0, endSeconds: 2, replace: true }), "destructive");
  assert.equal(await rpc("CaptureRpc.trimRecording", { path: "/v.mp4", startSeconds: 0, endSeconds: 2 }), "local-write");
  assert.equal(await rpc("CaptureRpc.saveImage", { path: "/s.png", pngBase64: "" }), "destructive", "over the original unless a copy is asked for");
  assert.equal(await rpc("CaptureRpc.saveImage", { path: "/s.png", pngBase64: "", asCopy: true }), "local-write");
});

test("an app command that throws unsaved changes away asks", async () => {
  assert.equal(await app("org.appmage.TextEditor", "text-editor.tab.close", { tabId: "a", discardChanges: true }), "destructive");
  assert.equal(await app("org.appmage.TextEditor", "text-editor.tab.close", { tabId: "a" }), "local-write");
  assert.equal(await app("org.appmage.Photos", "photos.save", { filePath: "/p.png", replace: true }), "destructive");
  assert.equal(await app("org.appmage.Draw", "draw.export.png", { filePath: path.join(home, "letter.txt") }), "destructive");
  assert.equal(await app("org.appmage.Draw", "draw.export.png", {}), "local-write", "a free name is found");
  assert.equal(await app("org.appmage.Browser", "browser.page.save", { filePath: path.join(home, "letter.txt") }), "destructive");
  assert.equal(await app("org.appmage.Browser", "browser.page.save", { filePath: "~/letter.txt" }), "destructive", "the person's home as they write it");
  assert.equal(await app("org.appmage.Browser", "browser.page.save", { filePath: path.join(home, "tea.mhtml") }), "local-write");
});

test("the same holds when another method passes the operation on", async () => {
  const operation = { kind: "command", id: "text-editor.tab.close", value: { tabId: "a", discardChanges: true } };
  assert.equal(await rpc("UiControllerRpc.executeSemantic", { target: { appId: "org.appmage.TextEditor" }, operation }), "destructive");
});

test("a file that can't be looked at counts as one that is there", async () => {
  assert.equal(await losesSomething({ replaces: "file" }, { file: `${"x".repeat(5000)}` }, home), true);
  assert.equal(await losesSomething({ replaces: "file" }, {}, home), false);
  assert.equal(await losesSomething(null, { replace: true }, home), false);
});

test("the build refuses an operation that can lose something and does not say when", () => {
  const item = { id: "XRpc.save", risk: "local-write", inputs: ["path", "overwrite"] };
  assert.match(lossProblems([item])[0], /overwrite/u);
  assert.deepEqual(lossProblems([{ ...item, loses: { overwrite: true } }, { ...item, risk: "outward" }, { ...item, agent: false }, { ...item, texts: ["overwrite"] }]), []);
  assert.match(lossProblems([{ ...item, loses: { replaces: "file" } }])[0], /not an input/u);
  assert.deepEqual(catalogueFields('loses: { replaces: "filePath", createOnly: false }').loses, { replaces: "filePath", createOnly: false });
  assert.throws(() => catalogueFields("loses: { mode: MODES.replace }"), /loses takes/u);
});
