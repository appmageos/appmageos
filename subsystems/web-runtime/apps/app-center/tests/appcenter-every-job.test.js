// Every job of the coverage plan has a check here, every command of App Center is a job, and so is every store method its
// window calls. What stays with the person has no command, and the plan says so.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

const read = file => readFile(new URL(file, import.meta.url), "utf8");
const plan = JSON.parse(await read("./qualification.json"));
const { jobs, unsupportedJobs } = plan.operationInventory;

test("Manage Boxes and the account button open the place they name, and nothing else", async t => {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const asked = [];
  Object.assign(app, { t: text => text, workspaceHost: { querySelector: selector => (selector === ".ac-grid" ? {} : null) }, rpc: async (method, params) => { asked.push([method, params]); return {}; } });
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  await app.applicationContract.execute("appcenter.boxes.open", {});
  await app.applicationContract.execute("appcenter.account.open", {});
  assert.deepEqual(asked, [["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Machines", tab: "boxes" }], ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "appmage-account" }]]);
});

test("every job of the plan has a host check, and every command is a job", async () => {
  const ids = jobs.map(({ id }) => id).sort();
  assert.deepEqual([...new Set(plan.qualification.checks.filter(({ kind }) => kind === "host").flatMap(check => check.jobs))].sort(), ids);
  const commands = [...(await read("../src/client/components/OsAppCenterApp.js")).matchAll(/= command\(\{\s*id: "([^"]+)"/gu)].map(([, id]) => id).sort();
  assert.ok(commands.length > 20);
  assert.deepEqual([...new Set(jobs.map(({ execution }) => execution.reference).filter(id => id.startsWith("appcenter.")))].sort(), commands);
});

test("every store method the window calls is a job of its own, or stays with the person", async () => {
  const called = new Set([...(await read("../src/client/StoreViews.js")).matchAll(/rpc\("((?:AppStore|Creation)Rpc\.[A-Za-z]+)"/gu)].map(([, id]) => id));
  const covered = new Set(jobs.map(({ execution }) => execution.reference));
  // The Assistant makes the fixes itself from AppStoreRpc.fixRequest; the button only starts a conversation with it.
  const persons = { "AppStoreRpc.signIn": "sign-in-with-password", "CreationRpc.installUnsigned": "install-unsigned-app" };
  assert.ok(covered.has("AppStoreRpc.fixRequest"));
  for (const id of called) {
    if (id === "AppStoreRpc.fixWithAssistant") continue;
    if (persons[id]) assert.ok(unsupportedJobs.some(job => job.id === persons[id] && job.reason), id);
    else assert.ok(covered.has(id), id);
  }
  assert.ok(called.has("AppStoreRpc.publish") || /AppStoreRpc\.publish/u.test(await read("../src/client/StoreViews.js")));
  assert.ok(covered.has("AppStoreRpc.publish") && covered.has("AppStoreRpc.updateListing"));
});
