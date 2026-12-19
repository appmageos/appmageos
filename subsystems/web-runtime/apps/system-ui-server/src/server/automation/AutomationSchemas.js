import { z } from "../../../../user-session-server/src/runtime-kit/index.js";

export const AUTOMATION_SCHEMA_VERSION = 1;
export const AUTOMATION_NAMESPACES = ["system", "user", "project"];
export const AUTOMATION_EFFECTS = ["read", "local-write", "external-write", "communication", "privileged"];

const Identifier = z.string().min(3).max(240).regex(/^[a-z0-9][a-z0-9._-]*$/u);
const Version = z.string().min(1).max(80);
const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const JsonSchema = z.record(z.unknown());
const SourceReference = z.object({
  root: z.string().min(1).max(120),
  path: z.string().min(1).max(1000),
  symbols: z.array(z.string().min(1).max(240)).default([])
});

export const AutomationRetrySchema = z.object({
  classification: z.enum(["never", "safe", "idempotency-key-required"]),
  maxAttempts: z.number().int().min(1).max(10).default(1),
  backoffMs: z.number().int().min(0).max(60000).default(0)
});

export const AutomationVerificationSchema = z.object({
  kind: z.enum(["return-schema", "state", "ui-state", "event", "custom-action"]),
  description: z.string().min(1).max(500),
  actionId: Identifier.optional()
});

export const AutomationActionSchema = z.object({
  schemaVersion: z.literal(AUTOMATION_SCHEMA_VERSION),
  kind: z.literal("action"),
  id: Identifier,
  version: Version,
  owner: z.object({ app: z.string().min(3).max(240).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u), component: z.string().min(1).max(240), contact: z.string().max(240).optional() }),
  maturity: z.enum(["experimental", "preview", "stable", "deprecated"]),
  description: z.string().min(1).max(1000),
  inputSchema: JsonSchema,
  outputSchema: JsonSchema,
  capabilities: z.array(Identifier).default([]),
  effect: z.enum(AUTOMATION_EFFECTS),
  permissions: z.array(Identifier).default([]),
  idempotency: z.enum(["idempotent", "keyed", "non-idempotent"]),
  retry: AutomationRetrySchema,
  timeout: z.object({ defaultMs: z.number().int().positive().max(300000), maximumMs: z.number().int().positive().max(600000) })
    .refine(value => value.defaultMs <= value.maximumMs, "Default timeout cannot exceed maximum timeout"),
  preconditions: z.array(z.string().min(1).max(500)).default([]),
  verification: z.array(AutomationVerificationSchema).min(1),
  cancellation: z.enum(["unsupported", "cooperative", "immediate"]),
  compensationAction: Identifier.optional(),
  redaction: z.object({ inputPaths: z.array(z.string()).default([]), outputPaths: z.array(z.string()).default([]) }),
  implementation: z.object({ adapter: z.enum(["service", "semantic-ui", "os", "accessibility"]), target: z.string().min(1).max(500) }),
  source: z.array(SourceReference).min(1),
  docs: z.array(z.string().min(1).max(1000)).min(1),
  tests: z.array(z.string().min(1).max(1000)).min(1)
}).strict();

const StepBase = z.object({
  id: Identifier,
  timeoutMs: z.number().int().positive().max(300000).optional(),
  when: z.object({ path: z.string().min(1).max(500), equals: z.unknown() }).optional(),
  onFailure: z.enum(["stop", "continue", "compensate"]).default("stop")
});

const ActionStep = StepBase.extend({
  type: z.literal("action"),
  action: Identifier,
  version: Version.optional(),
  input: z.record(z.unknown()).default({})
}).strict();
const WaitStep = StepBase.extend({
  type: z.literal("wait"),
  event: Identifier,
  predicate: z.record(z.unknown()).optional()
}).strict();
const AssertStep = StepBase.extend({
  type: z.literal("assert"),
  actual: z.string().min(1).max(500),
  operator: z.enum(["equals", "not-equals", "contains", "exists", "matches"]),
  expected: z.unknown().optional()
}).strict();
const SetStep = StepBase.extend({ type: z.literal("set"), name: Identifier, value: z.unknown() }).strict();
const EmitStep = StepBase.extend({ type: z.literal("emit"), name: Identifier, value: z.string().min(1).max(500) }).strict();
const CallStep = StepBase.extend({
  type: z.literal("call"),
  rpc: z.string().regex(/^[A-Za-z][A-Za-z0-9]*Rpc\.[A-Za-z][A-Za-z0-9]*$/u),
  params: z.record(z.unknown()).default({}),
  migrationOnly: z.literal(true)
}).strict();

export const AutomationStepSchema = z.discriminatedUnion("type", [ActionStep, WaitStep, AssertStep, SetStep, EmitStep, CallStep]);

export const AutomationRoutineSchema = z.object({
  schemaVersion: z.literal(AUTOMATION_SCHEMA_VERSION),
  kind: z.literal("routine"),
  id: Identifier,
  version: Version,
  title: z.string().min(1).max(300),
  description: z.string().min(1).max(1000),
  maturity: z.enum(["draft", "experimental", "preview", "stable", "deprecated"]),
  parameters: JsonSchema,
  outputs: JsonSchema,
  capabilities: z.array(Identifier).default([]),
  permissions: z.array(Identifier).default([]),
  effects: z.array(z.enum(AUTOMATION_EFFECTS)).min(1),
  expectedState: z.record(z.unknown()).default({}),
  maximumCalls: z.number().int().min(1).max(500),
  maximumDurationMs: z.number().int().positive().max(1800000),
  steps: z.array(AutomationStepSchema).min(1).max(500),
  finalAssertions: z.array(AssertStep).default([]),
  source: z.array(SourceReference).min(1),
  docs: z.array(z.string().min(1).max(1000)).min(1),
  tests: z.array(z.string().min(1).max(1000)).min(1)
}).strict().superRefine((routine, context) => {
  const ids = new Set();
  for (const step of routine.steps) {
    if (ids.has(step.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate step ID: ${step.id}`, path: ["steps"] });
    ids.add(step.id);
  }
});

const ScheduleTargetSchema = z.object({
  namespace: z.enum(AUTOMATION_NAMESPACES).optional(),
  kind: z.enum(["action", "routine"]),
  id: Identifier,
  version: Version.optional(),
  parameters: z.record(z.unknown()).default({})
}).strict();

const CalendarTriggerSchema = z.object({
  type: z.literal("calendar"),
  expression: z.string().min(1).max(500),
  timezone: z.string().min(1).max(120)
}).strict();
const IntervalTriggerSchema = z.object({
  type: z.literal("interval"),
  everySeconds: z.number().int().min(60).max(31_536_000),
  anchor: z.string().datetime({ offset: true }).optional(),
  jitterSeconds: z.number().int().min(0).max(86_400).default(0)
}).strict();
const EventTriggerSchema = z.object({
  type: z.literal("event"),
  event: Identifier,
  predicate: z.record(z.unknown()).optional(),
  debounceMs: z.number().int().min(0).max(300_000).default(0)
}).strict();

export const AutomationScheduleSchema = z.object({
  schemaVersion: z.literal(AUTOMATION_SCHEMA_VERSION),
  kind: z.literal("schedule"),
  id: Identifier,
  version: Version,
  title: z.string().min(1).max(300),
  description: z.string().min(1).max(1000),
  maturity: z.enum(["draft", "experimental", "preview", "stable", "deprecated"]),
  enabled: z.boolean().default(false),
  target: ScheduleTargetSchema,
  trigger: z.discriminatedUnion("type", [CalendarTriggerSchema, IntervalTriggerSchema, EventTriggerSchema]),
  overlapPolicy: z.enum(["forbid", "replace", "allow"]).default("forbid"),
  maximumConcurrentRuns: z.number().int().min(1).max(10).default(1),
  missedRunPolicy: z.enum(["skip", "run-once", "catch-up"]).default("skip"),
  maximumCatchUpRuns: z.number().int().min(1).max(100).default(1),
  conditions: z.object({
    network: z.enum(["any", "online", "unmetered"]).default("any"),
    power: z.enum(["any", "ac"]).default("any"),
    idle: z.boolean().optional()
  }).default({}),
  startsAt: z.string().datetime({ offset: true }).optional(),
  endsAt: z.string().datetime({ offset: true }).optional(),
  permissions: z.array(Identifier).default([]),
  effects: z.array(z.enum(AUTOMATION_EFFECTS)).min(1),
  source: z.array(SourceReference).min(1),
  docs: z.array(z.string().min(1).max(1000)).min(1),
  tests: z.array(z.string().min(1).max(1000)).min(1)
}).strict().superRefine((schedule, context) => {
  if (schedule.overlapPolicy !== "allow" && schedule.maximumConcurrentRuns !== 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Only allow overlapPolicy may use more than one concurrent run", path: ["maximumConcurrentRuns"] });
  }
  if (schedule.missedRunPolicy !== "catch-up" && schedule.maximumCatchUpRuns !== 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Only catch-up missedRunPolicy may request multiple catch-up runs", path: ["maximumCatchUpRuns"] });
  }
  if (schedule.startsAt && schedule.endsAt && Date.parse(schedule.startsAt) >= Date.parse(schedule.endsAt)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "endsAt must be later than startsAt", path: ["endsAt"] });
  }
});

export const AutomationLiveTargetSchema = z.object({
  surface: z.string().min(1).max(128),
  surfaceKind: z.string().min(1).max(80).optional(),
  appId: z.string().min(1).max(240).nullable().optional(),
  windowInstanceId: z.string().min(1).max(240).nullable().optional(),
  controllerInstanceId: z.string().min(1).max(240),
  generation: z.number().int().positive(),
  topLevelRoute: z.string().max(1000).optional(),
  currentView: z.string().max(240).nullable().optional(),
  sessionId: z.string().min(1).max(240).optional(),
  entrypoint: z.string().min(1).max(240).optional()
}).strict();

export const AutomationPlanSchema = z.object({
  schemaVersion: z.literal(AUTOMATION_SCHEMA_VERSION),
  kind: z.literal("plan"),
  id: Identifier,
  subject: z.object({ namespace: z.enum(AUTOMATION_NAMESPACES), kind: z.enum(["action", "routine"]), id: Identifier, version: Version, digest: Digest }),
  actions: z.array(z.object({ namespace: z.enum(AUTOMATION_NAMESPACES), id: Identifier, version: Version, digest: Digest })),
  parameters: z.record(z.unknown()),
  executionContext: z.object({
    uid: z.number().int().nonnegative(),
    surface: AutomationLiveTargetSchema.optional()
  }),
  capabilityDigest: Digest,
  targetFingerprint: z.string().min(1).max(1000),
  effects: z.array(z.enum(AUTOMATION_EFFECTS)),
  permissions: z.array(Identifier),
  maximumCalls: z.number().int().positive().max(500),
  deadline: z.string().datetime({ offset: true }),
  digest: Digest
}).strict();

export const AutomationExecutionSchema = z.object({
  schemaVersion: z.literal(AUTOMATION_SCHEMA_VERSION),
  kind: z.literal("execution"),
  id: Identifier,
  planDigest: Digest,
  actor: z.string().min(1).max(240),
  status: z.enum(["pending", "running", "succeeded", "failed", "cancelled", "compensating"]),
  startedAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }).optional(),
  traceId: z.string().min(1).max(128),
  steps: z.array(z.object({
    id: Identifier,
    status: z.string(),
    attempts: z.number().int().nonnegative(),
    durationMs: z.number().nonnegative(),
    errorCode: z.string().optional(),
    verification: z.array(z.object({ kind: z.string(), passed: z.boolean(), evidenceDigest: Digest.optional() })).default([])
  })),
  sanitizedOutputs: z.record(z.unknown()).default({})
}).strict();

export const AutomationRecordSchema = z.object({
  schemaVersion: z.literal(AUTOMATION_SCHEMA_VERSION),
  kind: z.literal("recording"),
  id: Identifier,
  status: z.enum(["recording", "stopped", "promoted"]),
  startedAt: z.string().datetime({ offset: true }),
  stoppedAt: z.string().datetime({ offset: true }).optional(),
  events: z.array(z.object({ timestamp: z.string().datetime({ offset: true }), type: z.enum(["action", "rpc", "wait", "assertion", "diagnostic"]), sanitized: z.boolean(), data: z.record(z.unknown()) })).max(5000)
}).strict();

export const AutomationCatalogManifestSchema = z.object({
  schemaVersion: z.literal(AUTOMATION_SCHEMA_VERSION),
  namespace: z.enum(AUTOMATION_NAMESPACES),
  revision: Digest,
  generatedAt: z.string().datetime({ offset: true }),
  artifacts: z.array(z.object({ kind: z.enum(["action", "routine", "schedule"]), id: Identifier, version: Version, path: z.string().min(1).max(1000), digest: Digest }))
}).strict();

export const AUTOMATION_SCHEMAS = Object.freeze({
  action: AutomationActionSchema,
  routine: AutomationRoutineSchema,
  schedule: AutomationScheduleSchema,
  plan: AutomationPlanSchema,
  execution: AutomationExecutionSchema,
  recording: AutomationRecordSchema,
  catalog: AutomationCatalogManifestSchema
});
