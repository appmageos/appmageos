import test from "node:test";
import assert from "node:assert/strict";
import {
  AutomationActionSchema,
  AutomationRoutineSchema,
  AutomationScheduleSchema
} from "../src/server/automation/AutomationSchemas.js";

const source = [{ root: "system-ui", path: "src/server/services/ExampleService.js", symbols: ["ExampleService"] }];

function action(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: "action",
    id: "org.appmage.settings.read-theme",
    version: "1.0.0",
    owner: { app: "org.appmage.settings", component: "ThemeService" },
    maturity: "preview",
    description: "Read the effective theme.",
    inputSchema: { type: "object", additionalProperties: false },
    outputSchema: { type: "object" },
    capabilities: ["org.appmage.settings.theme"],
    effect: "read",
    permissions: [],
    idempotency: "idempotent",
    retry: { classification: "safe", maxAttempts: 2, backoffMs: 50 },
    timeout: { defaultMs: 2000, maximumMs: 5000 },
    preconditions: [],
    verification: [{ kind: "return-schema", description: "Output matches the declared schema." }],
    cancellation: "cooperative",
    redaction: { inputPaths: [], outputPaths: [] },
    implementation: { adapter: "service", target: "ThemeService.getState" },
    source,
    docs: ["system:ai-agent/ui-and-rpc-automation"],
    tests: ["tests/theme-service.test.js"],
    ...overrides
  };
}

test("action contracts require effects, verification, ownership, source, docs, and tests", () => {
  assert.equal(AutomationActionSchema.parse(action()).id, "org.appmage.settings.read-theme");
  for (const field of ["effect", "verification", "owner", "source", "docs", "tests"]) {
    const candidate = action();
    delete candidate[field];
    assert.equal(AutomationActionSchema.safeParse(candidate).success, false, `missing ${field} must fail`);
  }
});

test("trusted routines reject shell, eval, dynamic actions, and duplicate steps", () => {
  const base = {
    schemaVersion: 1,
    kind: "routine",
    id: "org.appmage.settings.inspect-theme",
    version: "1.0.0",
    title: "Inspect theme",
    description: "Reads and verifies the current theme.",
    maturity: "draft",
    parameters: { type: "object" },
    outputs: { type: "object" },
    capabilities: [],
    permissions: [],
    effects: ["read"],
    expectedState: {},
    maximumCalls: 2,
    maximumDurationMs: 5000,
    steps: [{ id: "read", type: "action", action: "org.appmage.settings.read-theme", input: {} }],
    finalAssertions: [],
    source,
    docs: ["system:ai-agent/ui-and-rpc-automation"],
    tests: ["tests/theme-routine.test.js"]
  };
  assert.equal(AutomationRoutineSchema.safeParse(base).success, true);
  assert.equal(AutomationRoutineSchema.safeParse({ ...base, steps: [{ id: "bad", type: "shell", command: "true" }] }).success, false);
  assert.equal(AutomationRoutineSchema.safeParse({ ...base, steps: [{ id: "bad", type: "eval", script: "1" }] }).success, false);
  assert.equal(AutomationRoutineSchema.safeParse({ ...base, steps: [{ id: "bad", type: "action", action: "${input.action}", input: {} }] }).success, false);
  assert.equal(AutomationRoutineSchema.safeParse({ ...base, steps: [base.steps[0], base.steps[0]] }).success, false);
});

test("migration RPC calls are explicit and strictly named", () => {
  const step = {
    id: "legacy-call",
    type: "call",
    rpc: "ThemeRpc.getState",
    params: {},
    migrationOnly: true
  };
  const routine = {
    schemaVersion: 1, kind: "routine", id: "org.appmage.theme.legacy", version: "1",
    title: "Legacy", description: "Migration-only call.", maturity: "draft",
    parameters: {}, outputs: {}, capabilities: [], permissions: [], effects: ["read"],
    expectedState: {}, maximumCalls: 1, maximumDurationMs: 1000, steps: [step],
    finalAssertions: [], source, docs: ["doc"], tests: ["test"]
  };
  assert.equal(AutomationRoutineSchema.safeParse(routine).success, true);
  assert.equal(AutomationRoutineSchema.safeParse({ ...routine, steps: [{ ...step, rpc: "process.exit" }] }).success, false);
  assert.equal(AutomationRoutineSchema.safeParse({ ...routine, steps: [{ ...step, migrationOnly: false }] }).success, false);
});

test("schedules bind a static target and bounded trigger and recovery policies", () => {
  const schedule = {
    schemaVersion: 1, kind: "schedule", id: "org.appmage.files.daily-sort", version: "1.0.0",
    title: "Daily file sort", description: "Run the user's file sorting routine each morning.", maturity: "draft",
    enabled: false,
    target: { kind: "routine", id: "org.appmage.files.sort-downloads", parameters: {} },
    trigger: { type: "calendar", expression: "*-*-* 09:00:00", timezone: "Asia/Kolkata" },
    overlapPolicy: "forbid", maximumConcurrentRuns: 1,
    missedRunPolicy: "run-once", maximumCatchUpRuns: 1,
    conditions: { network: "any", power: "any" },
    permissions: [], effects: ["local-write"], source,
    docs: ["system:ai-agent/ui-and-rpc-automation"], tests: ["tests/files-schedule.test.js"]
  };
  assert.equal(AutomationScheduleSchema.safeParse(schedule).success, true);
  assert.equal(AutomationScheduleSchema.safeParse({ ...schedule, maximumConcurrentRuns: 2 }).success, false);
  assert.equal(AutomationScheduleSchema.safeParse({ ...schedule, target: { ...schedule.target, id: "${input.target}" } }).success, false);
  assert.equal(AutomationScheduleSchema.safeParse({ ...schedule, trigger: { type: "interval", everySeconds: 1 } }).success, false);
});
