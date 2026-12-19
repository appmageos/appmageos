// `automate`: apps' typed actions, routines and schedules (the Automation Catalog), one definition for
// os-cfg and the Assistant's `os` tool (CliGroup.js). Each command is one AutomationRpc call
// (src/server/rpc/AutomationRpc.js). Running a plan is the exception on the Assistant's side: it goes
// through the Assistant's own `actions` tool, whose approval card shows that exact plan (its digest,
// effect and parameters) and asks again when the plan changes (viaTool).
import { readFile } from "node:fs/promises";
import { defineCliGroup, defined, json, num, asksAgain } from "./CliGroup.js";

const filters = [
  { flag: "--namespace <namespace>", description: "system, user, or project" },
  { flag: "--kind <kind>", description: "action, routine, or schedule" },
  { flag: "--effect <effect>", description: "Filter by declared effect" },
  { flag: "--app <app>", description: "Filter by owning application ID" },
  { flag: "--maturity <maturity>", description: "Filter by maturity" },
  { flag: "--limit <count>", description: "Maximum summaries in this page", default: "10", type: "number" },
  { flag: "--cursor <cursor>", description: "Opaque nextCursor returned by the previous page" },
];
const filtersOf = (a) => defined({ namespace: a.namespace, kind: a.kind, effect: a.effect, app: a.app, maturity: a.maturity, limit: num(a.limit), cursor: a.cursor });

/** A plan: a plan JSON file, or the plan JSON itself (as `automate plan` returned it, envelope or not). */
async function planOf(value, ctx) {
  const text = typeof value === "string" && !value.trim().startsWith("{") ? await readFile(ctx.path(value), "utf8") : value;
  let decoded;
  try { decoded = typeof text === "string" ? JSON.parse(text) : text; } catch { throw Object.assign(new Error("the plan is not JSON (give a plan file or the plan from automate plan)"), { code: "INVALID_ARGS" }); }
  return decoded?.operation === "automate.plan" && decoded?.ok === true ? decoded.data : decoded;
}

export const AUTOMATE_CLI = defineCliGroup({
  namespace: "automate",
  rpcClass: "AutomationRpc",
  description: "Discover typed deterministic actions, routines, and schedules",
  docs: "agent.automation",
  reference: "summary",
  samples: { reference: "org.appmage.Settings:display.brightness", query: "brightness", executionId: "exec-1", planFile: "~/plan.json", name: "plan" },
  commands: {
    capabilities: { description: "What the Automation Catalog and its executor implement", risk: "read", rpc: "capabilities", params: () => ({}) },
    schema: { description: "JSON Schema 2020-12 of the automation records (one, or all)", risk: "read", args: ["[name]"], rpc: "schemas", params: (a) => defined({ name: a.name }) },
    list: { description: "A page of typed actions and routines", risk: "read", options: filters, rpc: "list", params: (a) => ({ options: filtersOf(a) }) },
    search: {
      description: "Find an action, routine or schedule by words", risk: "read", quick: true, args: ["query"],
      options: filters,
      rpc: "search", params: (a) => ({ query: a.query, options: filtersOf(a) }),
    },
    describe: { description: "One action: its parameters, effect and provenance", risk: "read", args: ["reference"], rpc: "describe", params: (a) => ({ reference: a.reference }) },
    plan: {
      description: "Compile one action into an exact digest-bound plan without executing it", risk: "read", args: ["reference"],
      options: [{ flag: "--parameters <json>", description: "JSON object matching the action input schema", default: "{}", type: "json" },
        { flag: "--surface <json>", description: "Exact semantic surface binding as JSON", type: "json" },
        { flag: "--output <file>", description: "Save the raw plan JSON for a later exact run", assistant: false, path: "write" }],
      rpc: "plan", params: (a) => ({ reference: a.reference, parameters: json(a.parameters) ?? {}, environment: defined({ surface: json(a.surface) }) }),
    },
    "execution-capabilities": { description: "The action execution boundary available in this runtime", risk: "read", rpc: "executionCapabilities", params: () => ({}) },
    "execution-doctor": { description: "Check catalog actions against the registered runtime handlers", risk: "read", rpc: "executionDoctor", params: () => ({}) },
    run: { allowance: asksAgain("runs whatever steps the automation holds"),
      description: "Run an exact plan (a plan file, or the plan from automate plan); never re-planned", risk: "local-write", effect: "destructive", args: [{ name: "planFile", path: "read-or-key" }],
      argDescriptions: { planFile: "A plan JSON file, or the plan JSON itself" },
      rpc: "run", params: async (a, ctx) => ({ plan: await planOf(a.planFile, ctx) }),
      // The Assistant runs it with its plan-bound approval (the actions tool), not a bare RPC call.
      viaTool: (params) => ({ tool: "actions", args: { operation: "run", plan: params.plan } }),
    },
    cancel: { allowance: asksAgain("stops an automation that the person started"), description: "Cancel a running execution, when its action allows it", risk: "local-write", args: ["executionId"], rpc: "cancel", params: (a) => ({ executionId: a.executionId }) },
    execution: { description: "One execution's durable, redacted record", risk: "read", args: ["executionId"], rpc: "execution", params: (a) => ({ executionId: a.executionId }) },
    history: { description: "Recent executions, newest first", risk: "read", options: [{ flag: "--limit <count>", description: "Maximum records", default: "20", type: "number" }],
      rpc: "history", params: (a) => ({ limit: num(a.limit) ?? 20 }) },
    doctor: { description: "Validate the automation catalogs and their artifacts", risk: "read", rpc: "doctor", params: () => ({}) },
  },
});
