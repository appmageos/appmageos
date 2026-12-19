// 2026-12-06 test laptop corpus: the cheap voice model ignored a top-ranked hint for a
// familiar command (files read for "quick look"), had no path for "delete that screenshot"
// (a stored reply keeps only its words), and got unrelated hints for "put it in the dock
// instead". The hint block now marks a clear best fit with its whole description, carries the
// previous turn's results, and ranks a short follow-up with the request it continues.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { hintQuery, hintLines, lastResultsLine } from "../src/server/ai/TurnHints.js";

const catalogue = await new AgentCatalogue().load();

test("a clear winner is the best fit, with its whole description", () => {
  const found = catalogue.suggest("quick look notes.txt and budget.txt in my AppMageTest folder", { limit: 3 });
  assert.equal(found[0].id, "app:org.appmage.Files:files.quicklook.open");
  assert.equal(found[0].best, true);
  assert.match(found[0].text, /reading it out is not previewing it/);
  const block = hintLines(found);
  assert.match(block, /^\[Best fit: run it now with do <id>\]\napp:org\.appmage\.Files:files\.quicklook\.open /);
});

test("a close race is no best fit", () => {
  const found = catalogue.suggest("pin calculator to the launcher", { limit: 3 });
  assert.ok(found.length > 1);
  assert.ok(!found.some((f) => f.best));
  assert.match(hintLines(found), /^\[May fit: run with do <id>\]\n/);
});

test("a short follow-up is ranked with the request it continues", () => {
  const history = [
    { role: "user", content: "pin the calculator to the start menu" },
    { role: "assistant", content: "I've pinned the calculator to your start menu." },
  ];
  const query = hintQuery(history, "actually, put it in the dock instead");
  assert.equal(query, "pin the calculator to the start menu actually, put it in the dock instead");
  // As in a turn: what the first request was already shown is left out, so the dock pin leads.
  const shown = new Set(["rpc:LauncherRpc.setAppPinnedInLauncher", "rpc:LauncherRpc.getPinnedApps"]);
  const ids = catalogue.suggest(query, { limit: 3, exclude: shown }).map((f) => f.id);
  assert.equal(ids[0], "rpc:DesktopWindowRpc.setAppPinned", ids.join());
  const alone = catalogue.suggest("actually, put it in the dock instead", { limit: 3, exclude: shown }).map((f) => f.id);
  assert.ok(!alone.includes("rpc:DesktopWindowRpc.setAppPinned"), alone.join());
  // A request that stands alone is ranked as said.
  assert.equal(hintQuery(history, "open the calculator"), "open the calculator");
});

test("the previous turn's results carry the path for 'that'", () => {
  const history = [
    { role: "user", content: "take a screenshot of the whole screen" },
    {
      role: "assistant",
      content: "I've taken a screenshot of your screen.",
      toolActivity: [
        { toolName: "os", args: { cmd: "caps rpc:SystemRpc.captureScreenshot" }, outcome: "executed", resultSummary: null },
        { toolName: "os_rpc_call", args: { method: "SystemRpc.captureScreenshot", params: { type: "screen" } }, outcome: "executed", resultSummary: "{\"ok\":true,\"method\":\"SystemRpc.captureScreenshot\",\"dispatched\":true,\"verified\":false,\"result\":{\"success\":true,\"filepath\":\"/home/me/Pictures/Screenshots/Shot_12-04-43.png\",\"bytes\":1397905,\"sc…" },
        { toolName: "os", args: { cmd: "files delete" }, outcome: "executed", resultSummary: "{\"ok\":false,\"path\":\"/home/me/x\"}" },
        { toolName: "os", args: { cmd: "files read" }, outcome: "refused", resultSummary: "{\"path\":\"/home/me/y\"}" },
      ],
    },
  ];
  assert.equal(lastResultsLine(history), "[Last turn's results] SystemRpc.captureScreenshot filepath=/home/me/Pictures/Screenshots/Shot_12-04-43.png");
  assert.equal(lastResultsLine([{ role: "assistant", content: "Hi." }]), "");
});

test("another app's command does not fit a request naming an app", () => {
  const ids = catalogue.suggest("whenever I open the calendar, put it on the right", { limit: 3 }).map((f) => f.id);
  assert.ok(!ids.includes("app:org.appmage.Calculator:calculator.evaluate"), ids.join());
  assert.ok(ids.includes("rpc:DesktopWindowRpc.rememberWindowPlace"), ids.join());
});
