import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { auditAppRpcUsage, extractLiteralRpcCalls, extractStaticRelativeImports } from "../../../../../scripts/check-agent-rpc-usage.mjs";
import { agentSource, agentSourceText } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";


test("RPC-use extractor records only literal call sites and static relative imports", () => {
  const source = [
    "// this.rpc(\"FakeRpc.nope\")",
    "import { Panel } from './panel/Panel.js';",
    "this.rpc('CalendarRpc.createEvent', { id: 1 });",
    "this.rpc(dynamicMethod, {});",
    "/* this.rpc(\"FakeRpc.nope\") */"
  ].join("\n");
  assert.deepEqual(extractLiteralRpcCalls(source), [{ id: "CalendarRpc.createEvent", line: 3 }]);
  assert.deepEqual(extractStaticRelativeImports(source), ["./panel/Panel.js"]);
});

test("RPC-use audit distinguishes owned Assistant calls from missing Calendar method", async () => {
  const [appsSource, rpcSource] = await Promise.all([agentSourceText("apps"), agentSourceText("rpc")]);
  const apps = JSON.parse(appsSource).apps;
  const methods = JSON.parse(rpcSource).methods;
  const agent = await auditAppRpcUsage(apps.find(app => app.id === "org.appmage.Agent"), methods);
  assert.ok(agent.calls.some(call => call.id === "AiAgentRpc.chat"));
  assert.equal(agent.findings.some(finding => finding.startsWith("AiAgentRpc.chat:")), false);
  const launch = methods.find(method => method.id === "DesktopAppRegistryRpc.launchApp");
  assert.equal(launch.agentScope, "global");
  assert.equal(agent.findings.some(finding => finding.startsWith("DesktopAppRegistryRpc.launchApp:")), false,
    "explicit global OS RPC calls are not missing app-domain ownership");
  const calendar = await auditAppRpcUsage(apps.find(app => app.id === "org.appmage.Calendar"), methods);
  assert.ok(calendar.calls.some(call => call.id === "CalendarRpc.createEvent" && call.source.includes("CalendarStateStore.js")),
    "static app-owned subcomponents must be traversed");
  assert.equal(calendar.findings.some(finding => finding.startsWith("CalendarRpc.importIcsStream:")), false,
    "the repaired obsolete import call must no longer appear");
  const missingMethod = await auditAppRpcUsage(apps.find(app => app.id === "org.appmage.Calendar"),
    methods.filter(method => method.id !== "CalendarRpc.createEvent"));
  assert.ok(missingMethod.findings.some(finding => finding.startsWith("CalendarRpc.createEvent: no generated decorated RPC method")),
    "an absent decorated method must be reported, never guessed into the contract");
});

test("global RPC scope is source-declared and extracted, never inferred from an empty owner list", async () => {
  const methods = (await agentSource("rpc")).methods;
  const globalClasses = ["AudioEngineRpc", "ClipboardRpc", "DesktopAppRegistryRpc", "DesktopWindowRpc",
    "NotificationRpc", "OSElevationRpc", "SystemRpc", "TaskRunnerRpc"];
  for (const className of globalClasses) {
    const source = await readFile(new URL(`../src/server/rpc/${className}.js`, import.meta.url), "utf8");
    assert.match(source, /static agentScope = "global"/u, `${className}: scope must be authored in RPC source`);
    const classMethods = methods.filter(method => method.class === className);
    assert.ok(classMethods.length > 0);
    assert.equal(classMethods.every(method => method.agentScope === "global"), true);
  }
  const calendarMethod = methods.find(method => method.id === "CalendarRpc.importIcs");
  assert.equal(calendarMethod.agentScope, undefined, "domain RPCs remain app-owned, not globally guessed");
});

test("package RPC audit traverses owned models and rejects forged package provenance", async () => {
  const apps = (await agentSource("apps")).apps;
  const methods = (await agentSource("rpc")).methods;
  const contacts = apps.find(app => app.id === "org.appmage.Contacts");
  const result = await auditAppRpcUsage(contacts, methods);
  assert.ok(result.calls.some(call => call.id === "ContactsRpc.getContact" && call.source.endsWith("/ContactsModel.js")));
  assert.equal(result.findings.length, 0);
  await assert.rejects(auditAppRpcUsage({...contacts, package:{name:'../system-ui-server',source:contacts.package.source}}, methods), /invalid package provenance/);
  await assert.rejects(auditAppRpcUsage({...contacts, component:{source:'subsystems/web-runtime/apps/system-ui-server/src/client/components/OsMailApp.js'}}, methods), /escapes client components/);
});
