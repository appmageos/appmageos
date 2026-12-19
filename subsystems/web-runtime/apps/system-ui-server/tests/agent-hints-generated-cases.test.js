// 2026-12-06 generated cases on a test laptop: ranking lost "copied" ("copi"), "hotkeys",
// and a request's second part; file names steered the hint; "make it bigger" with nothing before
// got guessed at; the background-model setting was hidden as Assistant self-configuration; an
// edit in an installed widget's folder was called done while the installed copy was unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { unclearLine } from "../src/server/ai/TurnHints.js";
import { isAssistantSelfService } from "../src/core/agent-self-services.js";
import { claimCheck, recordOf } from "../src/server/ai/tools/ClaimCheck.js";
import { deployPending } from "../src/server/ai/tools/DeployPending.js";

const catalogue = await new AgentCatalogue().load();
const ids = (text) => catalogue.suggest(text, { limit: 4 }).map((f) => f.id);

test("words people use for copying and shortcuts find the clipboard history and the shortcut sheet", () => {
  assert.equal(ids("when was the dentist, I copied it somewhere")[0], "rpc:ClipboardRpc.history");
  assert.ok(ids("I forget the hotkeys, show me the list").includes("rpc:DesktopWindowRpc.triggerShortcut"));
});

test("a file's name does not pick the action", () => {
  assert.equal(ids("take budget-notes.txt off my recent files, but keep the file")[0], "rpc:LauncherRpc.removeRecentFile");
});

test("each part of a two-part request gets its hint", () => {
  const both = ids("turn on snap to grid and remember window sizes");
  assert.ok(both.includes("setting:desktop-behavior.snapToGrid") && both.includes("setting:desktop-behavior.rememberSize"), both.join());
  const a11y = ids("turn off the magnifier and the colour filter");
  assert.ok(a11y.includes("setting:accessibility.magnifier") && a11y.includes("setting:accessibility.colorFilter"), a11y.join());
});

test("a request that does not say what it acts on is asked about, not guessed", () => {
  for (const said of ["make it bigger", "turn it off", "delete a file in my AppMageTest folder", "close one of my windows"]) assert.ok(unclearLine([], said), said);
  for (const said of ["turn off bluetooth", "make the text bigger", "delete that screenshot", "is it raining", "pin it to the dock"]) assert.equal(unclearLine([], said), "", said);
  assert.equal(unclearLine([{ role: "user", content: "open the calculator" }], "close it"), "");
});

test("the background-work model is the Assistant's to change; the rest of its service is not", () => {
  assert.equal(isAssistantSelfService("AiAgentRpc.setBackgroundModel"), false);
  assert.equal(isAssistantSelfService("AiAgentRpc.getBackgroundModel"), false);
  assert.equal(isAssistantSelfService("AiAgentRpc.setThreadPermissions"), true);
  assert.equal(isAssistantSelfService("AiAgentRpc"), true);
});

test("an edit in a creation project is not done until it is deployed again", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "deploy-pending-"));
  const widget = path.join(home, "widget-hello-test", "creation");
  await mkdir(widget, { recursive: true });
  await writeFile(path.join(widget, "creation.json"), "{}");
  await writeFile(path.join(widget, "index.html"), "Goodbye");
  const pending = await deployPending(path.join(widget, "index.html"));
  assert.match(pending, /CreationRpc\.deploy/);
  assert.equal(await deployPending(path.join(home, "notes.txt")), null);
  const edit = recordOf("edit_file", "local-write", { success: true, path: path.join(widget, "index.html"), pending });
  assert.ok(claimCheck("I've updated your Hello Test widget to say Goodbye.", [edit]), "claimed while not live");
  const installed = recordOf("os_rpc_call", "local-write", { ok: true, verified: true });
  assert.equal(claimCheck("I've updated your Hello Test widget to say Goodbye.", [edit, installed]), null);
});
