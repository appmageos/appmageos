import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const projectRoot = new URL("../../../../../", import.meta.url);
const read = path => readFile(new URL(path, projectRoot), "utf8");

test("Installer session action is global and Machines Blueprint export uses decorated RPC", async () => {
  const rpc = (await agentSource("rpc"));
  const apps = (await agentSource("apps"));
  const session = rpc.methods.find(method => method.id === "DesktopSessionRpc.requestAction");
  assert.equal(session?.agentScope, "global");
  const blueprint = rpc.methods.find(method => method.id === "MachinesWorkloadRpc.saveAsBlueprint");
  assert.ok(blueprint?.schemaExpression.includes("blueprintName"));
  assert.ok(apps.apps.find(app => app.id === "org.appmage.Machines")?.rpc.includes("TerminalRpc.createSession"));
  const windowSource = await read("subsystems/web-runtime/apps/machines/src/client/components/OsMachinesApp.js");
  assert.match(windowSource, /MachinesWorkloadRpc\.saveAsBlueprint/u);
  assert.match(windowSource, /blueprintName/u);
  assert.doesNotMatch(windowSource, /MachinesWorkloadRpc\.exportBlueprint/u);
});
