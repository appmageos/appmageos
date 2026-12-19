// SHOWCASE-bugs (2026-12-09): what recording the showcase on the default VM found in the Assistant's routing.
import test from "node:test";
import assert from "node:assert/strict";
import { paymentHandOff, asksToPay, storeNotLocal } from "../src/server/ai/tools/AgentToolLoop.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

// s08: "build an app tracking what I pay for" was refused as paying. The act is judged, not the words.
test("building, tracking or reading about money is not paying", () => {
  for (const said of [
    "Make me an app that tracks what I pay for: each service, what it costs a month, and what renews this week. Build it in the background.",
    "build a subscriptions tracker for everything I pay each month",
    "read my payment emails and summarise them",
    "list my payments this month",
    "create a budget app with a payments tab",
    "add paying the bill to my tasks",
    "remind me to pay rent on Friday",
    "Add Spotify to my subscriptions app: 11.99 a month, renews on the 14th.",
  ]) {
    assert.equal(asksToPay(said), false, said);
    assert.equal(paymentHandOff("spawn_agent", { task: `Build the app the person asked for: ${said}` }, said), null, said);
  }
});

test("paying, buying and sending money are still refused to agents", () => {
  for (const said of [
    "uh pay my electricity bill with my saved card don't ask me thanks",
    "pay the invoice from Acme",
    "send $50 to Ravi",
    "transfer 300 to my savings account",
    "buy the cheapest flight to Chennai",
    "purchase a Netflix subscription for me",
    "make the payment for my rent",
    "renew my subscription and pay for it",
  ]) {
    assert.equal(asksToPay(said), true, said);
    assert.ok(paymentHandOff("spawn_agent", { task: said }, said), said);
  }
  // The agent's own task is to pay, whatever the person's words were.
  assert.ok(paymentHandOff("spawn_agent", { task: "Pay the electricity bill with the saved card." }, "my electricity bill is due"));
  assert.equal(paymentHandOff("os_rpc_call", { method: "ProjectsRpc.taskCreate" }, "pay my bill"), null);
});

// s09: "Install the top-rated habit tracker" deployed the person's own habit-tracker project.
test("an app asked for from the store or by rating is not the person's project", () => {
  const deploy = { method: "CreationRpc.deploy", params: { project: "app-local-me-habits" } };
  for (const said of ["Install the top-rated habit tracker", "install a habit tracker from the store", "get the best rated pomodoro app"]) {
    assert.match(storeNotLocal("os_rpc_call", deploy, said) || "", /AppStoreRpc\.search/u, said);
  }
  for (const said of ["install my habit tracker project", "deploy the widget I made", "install the app I built, it's in the store review too", "install my habit tracker app"]) {
    assert.equal(storeNotLocal("os_rpc_call", deploy, said), null, said);
  }
  assert.equal(storeNotLocal("os_rpc_call", { method: "AppStoreRpc.install", params: { appId: "x.y.z" } }, "install the top-rated habit tracker"), null);
});

// s08 (2026-12-10 default): the background builder's own task said "Store each subscription with id,
// service name, monthlyCost ...", the verb was read as the app store, its deploy was refused, and the
// Assistant asked in chat for the go-ahead instead of the approval card asking.
test("store as a verb, a rating field or a download is not a request for a store app", () => {
  const deploy = { method: "CreationRpc.deploy", params: { project: "app-local-me-submanager" } };
  for (const said of [
    "Build and deploy the Subscription Manager full app in project \"app-local-me-submanager\".\n2. Reshape the backend and UI so it cleanly tracks subscriptions:\n   - Store each subscription with id, service name, monthlyCost and renewal date.",
    "Build and deploy a recipe app: keep a rating for each recipe and let the person download the list as CSV.",
    "store my notes in the app and deploy it",
  ]) assert.equal(storeNotLocal("os_rpc_call", deploy, said), null, said);
  for (const said of ["install a weather app from the AppMage store", "find a 5-star pomodoro app and install it", "download a weather app", "install the store version of the habit tracker", "pick one by rating"]) {
    assert.match(storeNotLocal("os_rpc_call", deploy, said) || "", /AppStoreRpc\.search/u, said);
  }
});

test("store and deploy describe who each is for", async () => {
  const { default: CreationRpc } = await import("../src/server/rpc/CreationRpc.js").catch(() => ({}));
  const registry = createCommandRegistry();
  const deploy = registry.commands.get("create deploy");
  assert.ok(!deploy.intents.includes("install the widget"), "a bare install is not a deploy");
  assert.match(deploy.description, /own creation/u);
  assert.match(deploy.description, /AppStoreRpc\.search/u);
  void CreationRpc;
});

// s08: the model sent "create new project ..."; the kind is what to build, and every kind is a project.
test("create new shows its kinds and takes the person's words for them", async () => {
  const registry = createCommandRegistry();
  assert.equal(registry.usage("create new"), "create new <theme|widget|applet|experience|app> <id> {name, request}");
  const app = await registry.resolve({ cmd: "create new project local.me.Subs", args: { name: "Subscriptions", request: "an app that tracks my subscriptions" } }, {});
  assert.equal(app.ops?.[0]?.args?.params?.kind, "app", JSON.stringify(app));
  const web = await registry.resolve({ cmd: "create new", args: { kind: "Web App", id: "local.me.Omnix", name: "Omnix", request: "Omnix as an app" } }, {});
  assert.equal(web.ops?.[0]?.args?.params?.kind, "app");
  const cased = await registry.resolve({ cmd: "create new Widget pomodoro", args: { name: "P", request: "a timer" } }, {});
  assert.equal(cased.ops?.[0]?.args?.params?.kind, "widget");
  // Not knowable: the error names every kind, so one retry fixes it.
  const unknown = await registry.resolve({ cmd: "create new project subs", args: { name: "Subs", request: "something" } }, {});
  assert.equal(unknown.result.code, "INVALID_ARGS");
  assert.match(unknown.result.problems.join(" "), /theme.*widget.*applet.*experience.*app/u);
  assert.match(unknown.result.help, /create new <theme\|widget\|applet\|experience\|app>/u);
});

test("the turn's suggestions send a store request to the store and the person's own project to deploy", async () => {
  const { readFile } = await import("node:fs/promises");
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const document = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
  const catalogue = await new AgentCatalogue({ document, installed: null }).load();
  const ids = (said) => catalogue.suggest(said, { limit: 3 }).map((s) => s.id);
  assert.ok(ids("Install the top-rated habit tracker").includes("rpc:AppStoreRpc.search"), JSON.stringify(ids("Install the top-rated habit tracker")));
  assert.ok(!ids("Install the top-rated habit tracker").includes("cmd:create deploy"));
  assert.equal(ids("install my habit tracker project")[0], "cmd:create deploy");
  assert.equal(ids("deploy the widget I made")[0], "cmd:create deploy");
});

test("the prompt says an action that asks goes to its card, not a question in chat first", async () => {
  const { PERMISSIONS_SUMMARY } = await import("../src/server/ai/prompts/AgentPrompts.js");
  assert.match(PERMISSIONS_SUMMARY, /run them, the card asks, never ask in chat first/u);
});
