// The jobs no other test ran, and the plan itself: every job has a host check and a live check.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { withBrowser } from "./helpers/browser-component-fixture.js";

test("reload asks for the page again, past the cache when wanted", () => withBrowser(async ({ component, posted }) => {
  const { id } = component.newTab({ url: "https://tea.test/" });
  await component.reloadBrowser({ tabId: id, bypassCache: true });
  const sent = posted.filter(message => /reload/u.test(message.action));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].tabId, id);
  await assert.rejects(component.reloadBrowser({ tabId: "gone" }), { code: "TARGET_NOT_READY" });
}));

test("forward is verified by the tab's real address changing", () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://tea.test/" });
  assert.equal((await component.forwardBrowser({})).verification.passed, true);
  component.bus.goForward = () => {};
  await assert.rejects(component.forwardBrowser({}), { code: "VERIFICATION_FAILED" });
}));

test("a consent page: the button asked for is pressed for the app that was named, or nothing is", () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://id.test/oauth/authorize" });
  let asked, answer = { ok: true, clicked: "Continue", consent: { provider: "id.test", app: "Tea Club" }, before: { url: "https://id.test/oauth/authorize" } };
  component.pageControl.consent = async (_tab, input) => { asked = input; return answer; };
  component.pageAfterAction = async () => ({ url: "https://tea.test/" });
  const { result } = await component.consentInPage({ text: "Continue", provider: "id.test", app: "Tea Club" });
  assert.deepEqual(asked, { text: "Continue", app: "Tea Club" });
  assert.deepEqual([result.clicked, result.app, result.after.url], ["Continue", "Tea Club", "https://tea.test/"]);
  answer = { ok: false, code: "CONSENT_CHANGED", error: "The page asks for another app." };
  await assert.rejects(component.consentInPage({ text: "Continue", provider: "id.test", app: "Tea Club" }), { code: "CONSENT_CHANGED" });
}));

test("the tab commands every window shares work on the Browser's own tabs", () => withBrowser(async ({ component, controller, contract }) => {
  component.installAgentTabCommands();
  const ids = () => contract.read("browser.tabs").value.tabs.map(tab => tab.id);
  const run = async (id, value) => { const own = controller.commands.get(id), result = await own.run(value); assert.equal((await own.verify(value, result)).passed, true, id); return result; };
  const first = component.newTab({ url: "https://tea.test/" }).id, second = component.newTab({ url: "https://jam.test/" }).id;
  await run("app.tab.select", first);
  assert.equal(contract.read("browser.state").value.activeTabId, first);
  await run("app.tab.pin.set", { tabId: second, pinned: true });
  await run("app.tab.pin.set", { tabId: second, pinned: false });
  component._addTabCallback ??= () => component.newTab({});
  const before = ids();
  await run("app.tab.new");
  assert.equal(ids().length, before.length + 1);
  await run("app.tabs.close-scope", { tabId: first, scope: "others", expectedTabIds: component.tabs.map(tab => tab.id) });
  assert.deepEqual(ids(), [first]);
}));

test("every job has a host check and a live check, and the live scripts know it", async () => {
  const { JOBS } = await import("../../../../../scripts/test/browser-live-contract.mjs");
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  // Pinning and closing several tabs are tried by the script every app with tabs shares.
  const shared = plan.qualification.checks.find(check => check.id === "shared-tabs").jobs;
  assert.deepEqual([...JOBS, ...shared].sort(), jobs);
  const everyday = await readFile(new URL("./live/everyday.live.mjs", import.meta.url), "utf8");
  const named = plan.qualification.checks.find(check => check.id === "everyday").jobs;
  for (const job of named) assert.ok(everyday.includes(`"${job}"`), job);
});
