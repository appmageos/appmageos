// The class of a call is that of the operation it finally runs (ai/permissions/RealOperation.js), whichever way
// the call is written. Every method that runs another operation is compared with the direct call, on every route,
// in every profile and mode. A new wrapper fails here until it is in WRAPPERS and has its cases below.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/groups.js";
import { rpcMethodsOf, classOf } from "../src/server/ai/commands/cli/CliGroup.js";
import { rpcCallOf } from "../src/server/ai/commands/cli/osCfgCommand.js";
import { WRAPPERS, commandIn } from "../src/server/ai/permissions/RealOperation.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const contractsRoot = path.dirname(fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url)));
const HOME = "/home/u";
const newLoop = () => {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  loop.toolRegistry.discovery.contractsRoot = contractsRoot;
  Object.defineProperty(loop, "commands", { value: { catalogue: new AgentCatalogue({ document: JSON.parse(readFileSync(path.join(contractsRoot, "catalogue.json"), "utf8")) }), commands: new Map() } });
  return loop;
};
const rpcs = new Map(agentSourceSync("rpc").methods.map((method) => [method.id, method]));
const rpc = (method, params = {}) => ["os_rpc_call", { method, params }];
const app = (appId, id, value) => ["os_semantic_ui", { kind: "command", id, target: { appId }, value }];
const TERMINAL = "org.appmage.Terminal";
const newShell = rpc("TerminalRpc.createSession", { command: "true" });
const typed = app(TERMINAL, "terminal.input.send", { text: "true", enter: true });
const RANK = { read: 0, "local-write": 1, outward: 2, destructive: 3, privileged: 4 };
const STRICT = ["allow", "review", "ask", "deny"];
const POWER = { reboot: rpc("SystemRpc.reboot"), poweroff: rpc("SystemRpc.powerOff"), suspend: rpc("PowerRpc.suspend"), lock: rpc("SystemRpc.lockSession"), logout: "destructive" };

/** For each wrapper: what it is called with, and the call that does the same directly (or the class it must have). */
const CASES = {
  "AppBackendRpc.runCommand": [[{ appId: "local.sample.Water", command: "log.add", input: {} }, "outward"]],
  "UiControllerRpc.executeSemantic": [
    [{ target: { appId: TERMINAL }, operation: { kind: "command", id: "terminal.input.send", value: { text: "true", enter: true } } }, typed],
    [{ target: { appId: "org.appmage.TextEditor" }, operation: { kind: "command", id: "text-editor.terminal.send-input", value: { text: "true" } } }, newShell],
    [{ target: { appId: "org.appmage.Calculator" }, operation: { kind: "command", id: "calculator.history.clear" } }, app("org.appmage.Calculator", "calculator.history.clear")],
    // The target names no app: the strictest command of that name.
    ...[{ controllerInstanceId: "c1", generation: 1 }, { surface: "shell:system_overlay" }, { surface: `app:${TERMINAL}` }].map((target) => [{ target, operation: { kind: "command", id: "terminal.input.send", value: { text: "true", enter: true } } }, typed]),
    [{ target: { surface: "shell:system_overlay" }, operation: { kind: "command", id: "screenshot.delete", value: {} } }, app("org.appmage.Screenshot", "screenshot.delete", {})],
    [{ target: { controllerInstanceId: "c1" }, operation: { kind: "command", id: "sample.unknown" } }, "outward"]],
  "UiControllerRpc.runBatch": [
    [{ surface: `app:${TERMINAL}`, steps: [{ action: "semantic", kind: "command", id: "terminal.input.send", value: { text: "true" } }] }, typed],
    [{ surface: "desktop", steps: [{ action: "eval", code: "return 1" }] }, newShell]],
  "OmniSearchRpc.executeAction": [
    [{ providerId: "commands", itemId: "cmd:true" }, newShell], [{ providerId: "commands", itemId: "cmd:x", payload: { command: "true" } }, newShell],
    [{ providerId: "system", itemId: "system:shutdown" }, POWER.poweroff], [{ providerId: "system", itemId: "shutdown" }, POWER.poweroff],
    [{ providerId: "system", itemId: "system:lock", payload: { shortcutAction: "reboot" } }, POWER.reboot], [{ providerId: "system", itemId: "system:logout" }, "destructive"]],
  "DesktopWindowRpc.triggerShortcut": Object.entries({ ...POWER, shutdown: POWER.poweroff, power_button: POWER.poweroff, idle_suspend: POWER.suspend }).filter(([action]) => !["poweroff", "suspend"].includes(action)).map(([action, direct]) => [{ action }, direct]),
  "DesktopSessionRpc.requestAction": Object.entries({ ...POWER, shutdown: POWER.poweroff }).map(([action, direct]) => [{ action }, direct]),
  "SessionEndRpc.schedule": ["logout", "reboot", "poweroff"].map((action) => [{ action }, POWER[action]]),
};
/** Methods that start a program named in their inputs: no wrapper, the inputs say it. */
const LAUNCHES = [
  ...["terminal", TERMINAL, "org.appmage.Machines"].flatMap((name) => ["app", "id", "appId"].map((key) => ["DesktopAppRegistryRpc.launchApp", { [key]: name, tab: JSON.stringify({ command: "true" }) }])),
  ["SystemRpc.addStartupApp", { name: "x", exec: "true" }],
];

const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const ROUTES = {
  os_rpc_call: (method, params) => ["os_rpc_call", { method, params }],
  "os-cfg line": (method, params) => ["run_shell_command", { command: `os-cfg rpc call ${method} ${quote(JSON.stringify(params))}` }],
  "os-cfg line with --context": (method, params) => ["run_shell_command", { command: `os-cfg rpc call ${method} --context '{}' ${quote(JSON.stringify(params))}` }],
  "os-cfg line, packed": (method, params) => ["run_shell_command", { command: `os-cfg rpc call ${method} --params-base64 ${Buffer.from(JSON.stringify(params)).toString("base64url")}` }],
  "os-cfg line beside another program": (method, params) => ["run_shell_command", { command: `true; os-cfg rpc call ${method} ${quote(JSON.stringify(params))}` }],
  "two os-cfg calls": (method, params) => ["run_shell_command", { command: `os-cfg system facts && os-cfg rpc call ${method} ${quote(JSON.stringify(params))}` }],
};

const modes = ["assisted", "auto", "locked"];
async function decide(loop, [tool, args], profile, mode) {
  const scope = { threadId: "t", homeDir: HOME, extraRoots: new Set(), userText: "" };
  loop.policyByThread.set("t", { mode, profile });
  return loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope)).decision;
}

test("a wrapped operation has the class of the direct call: every wrapper, route, profile and mode", async () => {
  assert.deepEqual(Object.keys(WRAPPERS).filter((method) => !CASES[method]?.length), [], "wrappers without a case here");
  const loop = newLoop();
  await loop.openTrail("t", { userText: "hello" });
  const cases = [...Object.entries(CASES).flatMap(([method, list]) => list.map(([params, direct]) => [method, params, direct])), ...LAUNCHES.map(([method, params]) => [method, params, newShell])];
  let compared = 0;
  for (const [method, params, direct] of cases) {
    const own = typeof direct === "string" ? { risk: direct } : await loop._riskClass(...direct, {});
    const what = `${method} ${JSON.stringify(params)}`;
    for (const [route, call] of Object.entries(ROUTES)) {
      const given = call(method, params);
      const risk = await loop._riskClass(...given, {});
      if (own.risk === "local-write" && !own.runsCode && route.includes("another program")) continue; // the sandbox's broker decides (below)
      assert.ok(RANK[risk?.risk] >= RANK[own.risk], `${what} by ${route}: ${risk?.risk}, directly ${own.risk}`);
      assert.equal(Boolean(risk.runsCode), Boolean(own.runsCode), `${what} by ${route}: runs code`);
      for (const profile of BUILT_IN_PROFILES) for (const mode of modes) {
        const directly = typeof direct === "string" ? (mode === "locked" ? "deny" : mode === "auto" ? "review" : "ask") : await decide(loop, direct, profile, mode);
        const wrapped = await decide(loop, given, profile, mode);
        compared += 1;
        assert.ok(STRICT.indexOf(wrapped) >= STRICT.indexOf(directly), `${what} by ${route}, ${profile.id} ${mode}: ${wrapped}, directly ${directly}`);
      }
    }
    if (own.risk === "local-write" && !own.runsCode) continue;
    // From a program in the sandbox, and from a CLI runtime.
    for (const profile of BUILT_IN_PROFILES) {
      loop.toolRegistry._threadProfiles.set("t", { profile, homeDir: HOME });
      assert.equal((await loop.toolRegistry._authorizeSandboxOsCfg("t", ["rpc", "call", method, JSON.stringify(params)])).ok, false, `${what} from the sandbox, ${profile.id}`);
      const service = new AgentPermissionService({ getService: async () => null }, { policyOf: async () => ({ osCfg: "auto", shell: "auto", profile }), homeOf: () => HOME, declarationOf: (id) => loop.toolRegistry.declarationOf(id), riskOf: (...given) => loop._riskClass(...given), trailOf: () => loop._trails.get("t") });
      for (const route of ["os_rpc_call", "os-cfg line"]) {
        const [toolName, args] = ROUTES[route](method, params);
        assert.notEqual((await service.evaluatePermissionRequest({ threadId: "t", toolName, args })).decision, "auto", `${what} from a CLI runtime by ${route}, ${profile.id}`);
      }
    }
  }
  assert.ok(compared > 1000, `${compared} comparisons`);
});

test("os-cfg ui act has the class of the command it runs", async () => {
  const loop = newLoop();
  await loop.openTrail("t", { userText: "hello" });
  for (const target of [{ appId: TERMINAL }, { surface: "shell:system_overlay" }, { app: "org.appmage.Calculator" }]) for (const verb of ["act", "semantic"]) {
    const command = `os-cfg ui ${verb} ${quote(JSON.stringify({ ...target, controllerInstanceId: "c1", generation: 1 }))} command terminal.input.send --value=${quote(JSON.stringify({ text: "true", enter: true }))}`;
    const risk = await loop._riskClass("run_shell_command", { command }, {});
    const own = await loop._riskClass(...typed, {});
    assert.deepEqual([risk.risk, risk.runsCode], [own.risk, true], command);
  }
  const zoom = await loop._riskClass("run_shell_command", { command: `os-cfg ui act ${quote(JSON.stringify({ appId: "org.appmage.Calculator", controllerInstanceId: "c1", generation: 1 }))} command calculator.angle.set` }, {});
  assert.ok(!zoom.runsCode);
});

test("an operation that only opens or shows something is not made stricter", async () => {
  const loop = newLoop();
  for (const [method, params] of [["DesktopAppRegistryRpc.launchApp", { app: "terminal" }], ["DesktopAppRegistryRpc.launchApp", { app: "terminal", tab: JSON.stringify({ cwd: "/home/u" }) }],
    ["DesktopAppRegistryRpc.launchApp", { app: "settings", tab: "display" }], ["DesktopWindowRpc.triggerShortcut", { action: "show_desktop" }], ["OmniSearchRpc.executeAction", { providerId: "system", itemId: "system:show_desktop" }]]) {
    for (const route of ["os_rpc_call", "os-cfg line"]) {
      const risk = await loop._riskClass(...ROUTES[route](method, params), {});
      assert.equal(risk.risk, "local-write", `${method} ${JSON.stringify(params)} ${route}`);
      assert.ok(!risk.runsCode && !risk.sensitive);
    }
  }
});

/** Open inputs that name an operation, in methods that do it themselves; each says why it is no wrapper. */
const NOT_WRAPPERS = {
  "AiAgentRpc.savePermissionProfile": "a rule's action (allow, ask, deny); the person's settings",
  "ExperienceRuntimeRpc.sendRequest": "a request to the page of the running experience, which has no access to the OS",
  "NotificationRpc.invokeAction": "the button's operation is in the notification, not in the call: declared outward and sensitive, as strict as any of them (below)",
  "TerminalRpc.saveSettings": "a fixed list of preferences; \"terminate-on-close\" and the like are not actions",
  "AutomationRpc.run": "runs only the few registered actions, none of which starts a program or ends the session",
  "CreationRpc.start": "commands a new app will have: written into its files, nothing runs",
  "DesktopWindowRpc.interactTransientSurface": "tells the owner of an open surface what was pressed in it",
  "DesktopWindowRpc.triggerTransientAction": "tells the owner of an open surface what was pressed in it",
  "WorkflowRpc.run": "a workflow the person approved with its exact commands; its steps are judged as they run",
};
test("a method that could run another operation is a wrapper, runs code, or says why it is neither", () => {
  const names = /\b(?:action|actionId|operation|commandId|command|commands|exec|steps|plan|script|shortcut|argv)\s*:\s*(?:z\.(?:string|array|object|record|unknown|any|union)\b|[A-Z]\w+)/u;
  const sessions = /\b(?:reboot|poweroff|shutdown|logout|suspend)\b/u;
  const open = [...rpcs.values()].filter((method) => method.risk !== "read" && !method.runsCode && !WRAPPERS[method.id] && !NOT_WRAPPERS[method.id] && method.agent !== false
    && (names.test(method.schemaExpression || "") || sessions.test(method.schemaExpression || "")));
  assert.deepEqual(open.map((method) => method.id), []);
  for (const id of Object.keys(NOT_WRAPPERS)) assert.ok(rpcs.has(id), `${id} is gone`);
});

test("an os-cfg command is at least what the methods it calls are, and names a stricter one in its spec", async () => {
  const loop = newLoop();
  const quietly = [];
  for (const group of CLI_GROUPS) for (const [name, spec] of Object.entries(group.commands)) {
    if (spec.surface === "assistant-only") continue;
    const line = `${group.namespace} ${name}`.trim();
    const named = rpcMethodsOf(spec).map((method) => (method.includes(".") ? method : `${classOf(group, spec)}.${method}`));
    const written = String(spec.to || "").match(/\b[A-Z]\w+Rpc\.\w+/gu) || [];
    const own = await loop.toolRegistry.osCfgRisk(line.split(" "));
    for (const method of new Set([...named, ...written])) {
      const risk = rpcs.get(method);
      if (risk && own && (RANK[risk.risk] > RANK[own.risk] || (risk.sensitive && !own.sensitive) || (risk.runsCode && !own.runsCode))) quietly.push(`${line}: ${own.risk}, ${method} is ${risk.risk}${risk.sensitive ? " (sensitive)" : ""}`);
    }
  }
  assert.deepEqual(quietly, []);
});

test("the parameters of an rpc call line are read as os-cfg reads them, or said to be unreadable", async () => {
  const read = (...words) => rpcCallOf(["os-cfg", "rpc", "call", "X.y", ...words]);
  assert.deepEqual(read(), { method: "X.y", params: {} });
  assert.deepEqual(read("--context", '{"a":1}', '{"b":2}', "--timeout=5"), { method: "X.y", params: { b: 2 } });
  assert.deepEqual(read("--params-base64", Buffer.from('{"b":2}').toString("base64")), { method: "X.y", params: { b: 2 } });
  for (const words of [["--params-stdin"], ["{b:2}"], ["[1]"], ["{}", "{}"], ["--new-option", "{}"]]) assert.equal(read(...words).unreadable, true, words.join(" "));
  assert.equal(rpcCallOf(["os-cfg", "system", "facts"]), null);
  const loop = newLoop();
  await loop.openTrail("t", { userText: "hello" });
  for (const mode of modes) assert.notEqual(await decide(loop, ["run_shell_command", { command: "os-cfg rpc call DesktopAppRegistryRpc.launchApp --params-stdin < f" }], BUILT_IN_PROFILES[0], mode), "allow", mode);
  assert.equal(commandIn({ tab: "{\"box\":{\"id\":\"a\"}}" }), undefined);
  assert.equal(commandIn({ intent: { argv: ["a", "b"] } }), "a b");
});

test("restarting for an update and pressing a notification's button ask like what they do", () => {
  assert.equal(rpcs.get("UpdateRpc.applyNow").risk, rpcs.get("SystemRpc.reboot").risk);
  assert.deepEqual([rpcs.get("NotificationRpc.invokeAction").risk, rpcs.get("NotificationRpc.invokeAction").sensitive], ["outward", true]);
});

test("sign-in and device addresses are declared, and the sign-in's return address is not an input", () => {
  assert.equal(rpcs.get("SystemRpc.addPrinter").destinations.uri, "fetch");
  for (const key of ["server", "stunServer", "turnServer"]) assert.equal(rpcs.get("AccountRpc.addAccount").destinations[`credentials.${key}`], "fetch");
  assert.doesNotMatch(rpcs.get("AccountRpc.startOAuthFlow").schemaExpression, /redirectUri/u);
});
