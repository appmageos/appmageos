// The machine agent has no session: its services find each other only in the map that apps/machine-agent/main.js
// builds. A name that is missing there fails at run time only, so every name its code asks for is checked here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APPS = fileURLToPath(new URL("../../", import.meta.url));
const MAIN = path.join(APPS, "machine-agent/main.js");
// Asked for in code the machine agent loads but never reaches. Judge each new one: is it reached without a session?
const NOT_REACHED = {
  "system-ui-server/src/server/services/AgentConnectionService.js DeviceTrustService": "_deviceTrustNotice: the machine agent sends the notice to every session instead",
  "system-ui-server/src/server/services/PlatformCapabilityService.js DesktopAppRegistryService": "openNetworkSignIn: opens the Browser of the person who asks",
  "system-ui-server/src/server/services/SystemMetricsService.js DesktopAppRegistryService": "names processes; the machine agent asks for none",
  "system-ui-server/src/server/services/SystemMetricsService.js org.appmage.Machines::MachinesService": "names a Box's processes; the machine agent asks for none",
};

/** Every file main.js loads, the service names each asks for, and what it uses of each service. */
async function namesAskedFor() {
  const files = new Set(), names = new Set(), used = new Set(), unread = [], open = [MAIN];
  while (open.length) {
    const file = open.pop();
    if (files.has(file)) continue;
    files.add(file);
    const text = await readFile(file, "utf8");
    for (const [, name] of text.matchAll(/getService\s*(?:\?\.)?\(\s*["'`]([^"'`]+)["'`]/gu)) names.add(`${path.relative(APPS, file)} ${name}`);
    // const x = await …getService("Name") … x.member, up to the end of that function.
    for (const found of text.matchAll(/^( *)(.*)getService\s*(?:\?\.)?\(\s*["'`]([^"'`]+)["'`]\)(.*)$/gmu)) {
      const [line, indent, before, name, after] = found, asked = `${path.relative(APPS, file)} ${name}`;
      const direct = after.match(/^\)*(?:\?\.|\.)(?!catch\b|then\b)(\w+)/u);
      if (direct) { used.add(`${asked}.${direct[1]}`); continue; }
      const then = text.slice(found.index + line.length).match(/^\s*\.then\(\((\w+)\) => \1(?:\?\.|\.)(\w+)/u);
      if (then) { used.add(`${asked}.${then[2]}`); continue; }
      const variable = before.match(/(\w+)\s*=[^=]*$/u)?.[1];
      if (!variable) { unread.push(asked); continue; }
      const rest = text.slice(found.index + line.length), end = rest.search(new RegExp(`^ {0,${Math.max(0, indent.length - 2)}}\\}`, "mu"));
      for (const [, member] of rest.slice(0, end < 0 ? undefined : end).matchAll(new RegExp(`\\b${variable}(?:\\?\\.|\\.)(\\w+)`, "gu"))) if (member !== "then") used.add(`${asked}.${member}`); // "then": is it a promise?
    }
    for (const [, from] of text.matchAll(/(?:\bfrom|^\s*import)\s*["'](\.[^"']+)["']/gmu)) open.push(path.resolve(path.dirname(file), from));
    for (const [, from] of text.matchAll(/\bimport\(\s*["'](\.[^"']+)["']/gu)) open.push(path.resolve(path.dirname(file), from));
  }
  return { files, names: [...names].sort(), used: [...used].sort(), unread };
}

test("every service the machine agent's code asks for is in its map", async () => {
  const { services } = await import(MAIN);
  const { files, names } = await namesAskedFor();
  for (const name of ["AgentConnectionService", "RemoteSessionService", "CommandExecutionService", "PlatformCapabilityService"]) {
    assert.ok([...files].some((file) => file.endsWith(`/${name}.js`)), `${name} was read`);
  }
  const missing = names.filter((entry) => !services.has(entry.split(" ")[1]));
  assert.deepEqual(missing, Object.keys(NOT_REACHED).sort());
});

test("every service in its map has what the machine agent's code uses of it", async () => {
  const { services } = await import(MAIN);
  const { used, unread } = await namesAskedFor();
  const inMap = (entry) => services.has(entry.split(" ")[1].split(".")[0]);
  const reached = used.filter(inMap);
  for (const use of ["OSSupernet.detach", "OSSupernet.getStatus", "RemoteSessionService.closeSession", "SystemMetricsService.sampleNow"]) {
    assert.ok(reached.some((entry) => entry.endsWith(` ${use}`)), `${use} was seen: ${reached.join(", ")}`);
  }
  assert.deepEqual(unread.filter(inMap), [], "every use can be read by this test");
  assert.deepEqual(reached.filter((entry) => { const [name, member] = entry.split(" ")[1].split("."); return !(member in services.get(name)); }), []);
});

test("the account gets this computer's figures from the one monitor, which runs nothing between two questions", async () => {
  const { services } = await import(MAIN);
  const metrics = services.get("SystemMetricsService"), connection = services.get("AgentConnectionService");
  const warnings = [];
  metrics.log = connection.log = { info() {}, debug() {}, error() {}, warn: (text) => warnings.push(text) };
  await metrics.initialize();
  const figures = await connection._collectMetrics();
  for (const name of ["loadAvg1m", "loadAvg5m", "ramTotalMb", "ramUsedMb", "diskTotalGb", "diskUsedGb", "cpuPercent"]) {
    assert.equal(typeof figures[name], "number", `${name}: ${JSON.stringify(figures)}`);
  }
  assert.ok(figures.ramTotalMb > 0 && figures.ramUsedMb <= figures.ramTotalMb);
  assert.deepEqual([metrics.timer, metrics.storage.timer, metrics._udevProc], [null, null, null], "no timer and no helper program");
  assert.deepEqual([metrics.lastGpuSampleAt, metrics.lastHardwareSampleAt, metrics.gpuSampling, metrics.hardwareSampling], [0, 0, false, false], "no sensors");
  assert.deepEqual(metrics.storage.model.volumes.map((volume) => volume.kind), ["data"], "no drives, no network mounts");
  assert.deepEqual(warnings, []);
});

test("figures that can't be read are logged once per cause", async () => {
  const { default: AgentConnectionService } = await import("../src/server/services/AgentConnectionService.js");
  let cause = "first";
  const connection = new AgentConnectionService({ getService() { throw new Error(cause); } }, { allowSystemUser: true });
  const warnings = [];
  connection.log = { info() {}, debug() {}, error() {}, warn: (text) => warnings.push(text) };
  assert.deepEqual([await connection._collectMetrics(), await connection._collectMetrics()], [{}, {}]);
  cause = "second";
  await connection._collectMetrics();
  assert.deepEqual(warnings.map((text) => text.split(": ").pop()), ["first", "second"]);
});
