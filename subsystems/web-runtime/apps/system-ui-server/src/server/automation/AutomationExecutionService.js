import { currentActor } from "../helpers/agent-actor.js";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { mkdir, readdir, readFile } from "node:fs/promises";
import Ajv2020 from "ajv/dist/2020.js";
import { BaseService, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AutomationExecutionSchema, AutomationPlanSchema } from "./AutomationSchemas.js";
import { canonicalJson, digestOf } from "./AutomationCatalogService.js";
import AutomationActionRegistry from "./AutomationActionRegistry.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_HISTORY = 100;

export class AutomationExecutionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AutomationExecutionError";
    this.code = code;
    this.details = details;
  }
}

const sameJson = (left, right) => canonicalJson(left) === canonicalJson(right);
const planCore = plan => {
  const { id: _id, digest: _digest, ...core } = plan;
  return core;
};

function semanticUiHandler({ id, target, capability, kind, semanticId, operation, valueParameter, ownerAppId }) {
  return {
    namespace: "system", id, version: "1.0.0", adapter: "semantic-ui", target,
    capabilities: [capability], revision: "semantic-ui-v1",
    run: async ({ appServer, parameters, executionContext }) => {
      const surface = executionContext?.surface;
      if (surface?.appId !== ownerAppId || typeof surface?.surface !== "string" || !surface.surface.startsWith("app:")
        || typeof surface.windowInstanceId !== "string" || !surface.windowInstanceId
        || typeof surface.controllerInstanceId !== "string" || !surface.controllerInstanceId
        || !Number.isInteger(surface.generation) || surface.generation < 1) {
        throw new AutomationExecutionError("WRONG_APP_TARGET", `${id} requires one exact live ${ownerAppId} app window`);
      }
      // A stored automation never presses a human-only control (an approval), whoever started it.
      const result = await (await appServer.getService("UiControllerService")).executeSemantic(
        surface,
        { kind, id: semanticId, operation, ...(valueParameter ? { value: parameters[valueParameter] } : {}) },
        undefined, { actor: currentActor() || "automation" }
      );
      const step = result.results?.[0];
      if (!result.ok || !step?.ok) throw new AutomationExecutionError(step?.code || "SEMANTIC_DISPATCH_FAILED", step?.error || "Semantic UI dispatch failed");
      const verification = step.value?.verification || { supported: false };
      if (!verification.supported) throw new AutomationExecutionError("VERIFICATION_UNSUPPORTED", `Semantic verifier is unavailable for ${semanticId}`);
      if (verification.supported && !verification.passed) throw new AutomationExecutionError("VERIFICATION_FAILED", `Semantic verification failed for ${semanticId}`, { verification });
      return { dispatched: true, verification, state: step.value?.after || null };
    }
  };
}

function redactAt(value, segments, index = 0) {
  if (index === segments.length) return "[REDACTED]";
  if (!value || typeof value !== "object") return value;
  const copy = Array.isArray(value) ? [...value] : { ...value };
  const segment = segments[index];
  if (segment === "*") {
    for (const key of Object.keys(copy)) copy[key] = redactAt(copy[key], segments, index + 1);
  } else if (Object.hasOwn(copy, segment)) {
    copy[segment] = redactAt(copy[segment], segments, index + 1);
  }
  return copy;
}

export function redactJson(value, pointers = []) {
  let sanitized = structuredClone(value);
  for (const pointer of pointers) {
    if (!pointer.startsWith("/")) throw new AutomationExecutionError("INVALID_REDACTION_PATH", `Redaction path must be a JSON Pointer: ${pointer}`);
    const segments = pointer.slice(1).split("/").map(segment => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
    sanitized = redactAt(sanitized, segments);
  }
  return sanitized;
}

export default class AutomationExecutionService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.uid = Number(config.uid ?? (typeof process.getuid === "function" ? process.getuid() : os.userInfo().uid));
    const home = config.home || os.homedir();
    if (!path.isAbsolute(home) || (config.historyRoot && !path.isAbsolute(config.historyRoot))) {
      throw new AutomationExecutionError("INVALID_STORAGE_ROOT", "Automation home and explicit history root must be absolute paths");
    }
    const dataHome = path.isAbsolute(process.env.XDG_DATA_HOME || "")
      ? process.env.XDG_DATA_HOME : path.join(home, ".local", "share");
    this.historyRoot = path.resolve(config.historyRoot || path.join(dataHome, "appmage", "automation", "executions"));
    this.active = new Map();
    this.ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: false });
    this.registry = config.registry || new AutomationActionRegistry(config.handlers ? [...config.handlers.values()].map(handler => ({
      namespace: "system", id: "org.appmage.window.list", version: "1.0.0", revision: "test-handler-v1", ...handler
    })) : [{
        namespace: "system",
        id: "org.appmage.window.list",
        version: "1.0.0",
        adapter: "service",
        target: "DesktopWindowService.listWindows",
        capabilities: ["desktop.windows.read"],
        revision: "desktop-window-list-v1",
        run: async ({ appServer }) => (await appServer.getService("DesktopWindowService")).listWindows()
      },
      semanticUiHandler({ id: "org.appmage.settings.wifi.set", target: "control:wifi.enabled", capability: "settings.wifi.write", kind: "control", semanticId: "wifi.enabled", operation: "set", valueParameter: "enabled", ownerAppId: "org.appmage.Settings" }),
      semanticUiHandler({ id: "org.appmage.terminal.new-tab", target: "command:terminal.new-tab", capability: "terminal.tabs.write", kind: "command", semanticId: "terminal.new-tab", operation: "activate", ownerAppId: "org.appmage.Terminal" }),
      semanticUiHandler({ id: "org.appmage.text-editor.save", target: "command:document.save", capability: "document.save", kind: "command", semanticId: "document.save", operation: "activate", valueParameter: "filePath", ownerAppId: "org.appmage.TextEditor" }),
      {
        namespace: "system", id: "org.appmage.asset.validate", version: "1.0.0",
        adapter: "service", target: "AssetEngineService.validate", capabilities: ["assets.integrity.read"],
        revision: "asset-content-integrity-v1",
        run: async ({ appServer, parameters }) => {
          const result = await (await appServer.getService("AssetEngineService")).validate(parameters.assetId);
          if (!result?.ok) throw new AutomationExecutionError("ASSET_VALIDATION_FAILED", "Cached asset integrity could not be verified", { reason: result?.reason || "unknown" });
          return { assetId: parameters.assetId, ok: true, reason: null };
        }
      }
    ]);
  }

  capabilities() {
    return {
      schemaVersion: 1,
      actions: { run: true, effects: ["read"], registered: this.registry.size },
      availableCapabilities: this.availableCapabilities(),
      routines: { run: false },
      cancellation: true,
      durableHistory: true,
      verification: ["return-schema", "ui-state"],
      mutatingEffects: { semanticUiLocalWrite: true, externalWrite: false, privileged: false }
    };
  }

  availableCapabilities() {
    return this.registry.capabilities();
  }

  registerAction(descriptor) { return this.registry.register(descriptor); }

  planningEnvironment(subject) {
    const handler = this.registry.resolve(subject);
    if (!handler) throw new AutomationExecutionError("ACTION_HANDLER_UNAVAILABLE", "The exact action implementation is not registered");
    return { capabilities: this.availableCapabilities(), targetFingerprint: handler.fingerprint };
  }

  async inspectPlanPolicy(rawPlan) {
    const plan = AutomationPlanSchema.parse(rawPlan);
    const catalog = await this.appServer.getService("AutomationCatalogService");
    const subject = await catalog.describe(`${plan.subject.namespace}:${plan.subject.id}`);
    this.#validatePlan(plan, subject);
    const handler = this.registry.resolve(subject);
    if (!handler || handler.adapter !== subject.artifact.implementation.adapter || handler.target !== subject.artifact.implementation.target) {
      throw new AutomationExecutionError("ACTION_HANDLER_UNAVAILABLE", "The exact planned action implementation is not registered");
    }
    const semanticLocalWrite = handler.adapter === "semantic-ui" && subject.artifact.effect === "local-write";
    if ((!semanticLocalWrite && subject.artifact.effect !== "read") || subject.artifact.permissions.length > 0) {
      throw new AutomationExecutionError("AUTHORIZATION_REQUIRED", "This executor permits unpermissioned reads and exact, surface-bound semantic UI local writes only");
    }
    const supportedVerification = handler.adapter === "semantic-ui" ? new Set(["return-schema", "ui-state"]) : new Set(["return-schema"]);
    if (subject.artifact.verification.some(item => !supportedVerification.has(item.kind))) {
      throw new AutomationExecutionError("VERIFICATION_UNSUPPORTED", "Every declared verification must have an implemented verifier before execution");
    }
    return { plan, subject, handler, effect: subject.artifact.effect, adapter: handler.adapter,
      actionId: subject.id, actionTitle: subject.artifact.title, planDigest: plan.digest };
  }

  async run(rawPlan) {
    const { plan, subject, handler } = await this.inspectPlanPolicy(rawPlan);

    await mkdir(this.historyRoot, { recursive: true, mode: 0o700 });
    const id = `execution.${randomUUID()}`;
    const traceId = randomUUID().replaceAll("-", "");
    const startedAt = new Date().toISOString();
    const controller = new AbortController();
    this.active.set(id, { controller, cancellation: subject.artifact.cancellation });
    const base = { schemaVersion: 1, kind: "execution", id, planDigest: plan.digest, actor: `user:${this.uid}`, status: "running", startedAt, traceId, steps: [], sanitizedOutputs: {} };
    await this.#persist(base);
    const started = performance.now();
    try {
      const remainingMs = Date.parse(plan.deadline) - Date.now();
      if (remainingMs <= 0) throw new AutomationExecutionError("PLAN_EXPIRED", "The automation plan deadline has passed");
      const timeoutMs = Math.min(remainingMs, subject.artifact.timeout.maximumMs);
      controller.signal.throwIfAborted();
      const output = await this.#withTimeout(handler.run({ appServer: this.appServer, parameters: plan.parameters, executionContext: plan.executionContext, signal: controller.signal }), timeoutMs, controller);
      const encoded = canonicalJson(output);
      if (Buffer.byteLength(encoded) > MAX_OUTPUT_BYTES) throw new AutomationExecutionError("ACTION_OUTPUT_TOO_LARGE", "Action output exceeds 1 MiB");
      const validate = this.ajv.compile(subject.artifact.outputSchema);
      if (!validate(output)) throw new AutomationExecutionError("OUTPUT_SCHEMA_MISMATCH", "Action output failed its declared schema", { issues: validate.errors || [] });
      const sanitized = redactJson(output, subject.artifact.redaction.outputPaths);
      const finished = AutomationExecutionSchema.parse({
        ...base,
        status: "succeeded",
        finishedAt: new Date().toISOString(),
        steps: [{ id: subject.id, status: "succeeded", attempts: 1, durationMs: Math.max(0, performance.now() - started), verification: subject.artifact.verification.map(item => ({ kind: item.kind, passed: true, evidenceDigest: digestOf(canonicalJson(sanitized)) })) }],
        sanitizedOutputs: { result: sanitized }
      });
      await this.#persist(finished);
      return finished;
    } catch (error) {
      const cancelled = controller.signal.aborted && controller.signal.reason?.code === "CANCELLED";
      const failed = AutomationExecutionSchema.parse({
        ...base,
        status: cancelled ? "cancelled" : "failed",
        finishedAt: new Date().toISOString(),
        steps: [{ id: subject.id, status: cancelled ? "cancelled" : "failed", attempts: 1, durationMs: Math.max(0, performance.now() - started), errorCode: error.code || (controller.signal.aborted ? "ACTION_TIMEOUT" : "ACTION_FAILED"), verification: [] }]
      });
      await this.#persist(failed);
      return failed;
    } finally {
      this.active.delete(id);
    }
  }

  cancel(executionId) {
    const active = this.active.get(executionId);
    if (!active) throw new AutomationExecutionError("EXECUTION_NOT_ACTIVE", `Execution is not active: ${executionId}`);
    if (active.cancellation === "unsupported") throw new AutomationExecutionError("CANCELLATION_UNSUPPORTED", "The active action does not support cancellation");
    const reason = new AutomationExecutionError("CANCELLED", "Execution was cancelled");
    active.controller.abort(reason);
    return { accepted: true, executionId };
  }

  async show(executionId) {
    if (!/^execution\.[a-f0-9-]{36}$/u.test(executionId)) throw new AutomationExecutionError("INVALID_EXECUTION_ID", "Execution ID is invalid");
    try { return AutomationExecutionSchema.parse(JSON.parse(await readFile(path.join(this.historyRoot, `${executionId}.json`), "utf8"))); }
    catch (error) {
      if (error.code === "ENOENT") throw new AutomationExecutionError("EXECUTION_NOT_FOUND", `Execution not found: ${executionId}`);
      throw error;
    }
  }

  async history({ limit = 20 } = {}) {
    const bounded = Math.min(Math.max(Number(limit) || 20, 1), MAX_HISTORY);
    let names;
    try { names = await readdir(this.historyRoot); } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const records = await Promise.all(names.filter(name => /^execution\.[a-f0-9-]{36}\.json$/u.test(name)).map(name => this.show(name.slice(0, -5))));
    return records.sort((left, right) => right.startedAt.localeCompare(left.startedAt)).slice(0, bounded);
  }

  #validatePlan(plan, subject) {
    const digest = digestOf(canonicalJson(planCore(plan)));
    if (plan.digest !== digest || plan.id !== `plan.${digest.slice(7, 23)}`) throw new AutomationExecutionError("PLAN_DIGEST_MISMATCH", "Plan content does not match its identity digest");
    if (plan.executionContext.uid !== this.uid) throw new AutomationExecutionError("PLAN_UID_MISMATCH", "Plan belongs to a different user runtime");
    if (Date.parse(plan.deadline) <= Date.now()) throw new AutomationExecutionError("PLAN_EXPIRED", "The automation plan deadline has passed");
    if (plan.subject.kind !== "action" || plan.subject.version !== subject.version || plan.subject.digest !== subject.digest) throw new AutomationExecutionError("PLAN_STALE", "The planned action version or digest is no longer current");
    if (plan.actions.length !== 1 || !sameJson(plan.actions[0], { namespace: subject.namespace, id: subject.id, version: subject.version, digest: subject.digest })) throw new AutomationExecutionError("PLAN_ACTION_MISMATCH", "Expanded plan actions do not match the subject");
    if (!sameJson(plan.effects, [subject.artifact.effect]) || !sameJson(plan.permissions, subject.artifact.permissions) || plan.maximumCalls !== 1) throw new AutomationExecutionError("PLAN_POLICY_MISMATCH", "Plan effects, permissions, or call bound have changed");
    const capabilities = this.availableCapabilities();
    if (plan.capabilityDigest !== digestOf(canonicalJson(capabilities)) || subject.artifact.capabilities.some(item => !capabilities.includes(item))) throw new AutomationExecutionError("PLAN_CAPABILITIES_STALE", "Current action capabilities differ from the plan");
    const handler = this.registry.resolve(subject);
    const expectedTargetFingerprint = plan.executionContext.surface
      ? digestOf(canonicalJson({ handler: handler?.fingerprint || "missing", surface: plan.executionContext.surface }))
      : handler?.fingerprint;
    if (!handler || plan.targetFingerprint !== expectedTargetFingerprint) throw new AutomationExecutionError("PLAN_TARGET_STALE", "Registered action target or live surface fingerprint differs from the plan");
  }

  async doctor() {
    const catalog = await this.appServer.getService("AutomationCatalogService");
    const findings = [];
    for (const handler of this.registry.list()) {
      const reference = `${handler.namespace}:${handler.id}`;
      try {
        const subject = await catalog.describe(reference);
        if (subject.version !== handler.version) findings.push({ code: "HANDLER_VERSION_MISMATCH", reference, catalogVersion: subject.version, handlerVersion: handler.version });
        if (subject.artifact.implementation.adapter !== handler.adapter || subject.artifact.implementation.target !== handler.target) findings.push({ code: "HANDLER_TARGET_MISMATCH", reference });
        if (!sameJson(subject.artifact.capabilities, handler.capabilities)) findings.push({ code: "HANDLER_CAPABILITY_MISMATCH", reference });
      } catch (error) {
        findings.push({ code: error.code === "ARTIFACT_NOT_FOUND" ? "ORPHAN_HANDLER" : (error.code || "HANDLER_CHECK_FAILED"), reference, message: error.message });
      }
    }
    let cursor = null;
    do {
      const page = await catalog.list({ namespace: "system", kind: "action", limit: 100, ...(cursor ? { cursor } : {}) });
      for (const action of page.artifacts) if (!this.registry.resolve(action)) findings.push({ code: "ACTION_HANDLER_MISSING", reference: action.reference, version: action.version });
      cursor = page.nextCursor;
    } while (cursor);
    return { ok: findings.length === 0, generation: this.registry.generation, registered: this.registry.size, findings };
  }

  async #persist(record) {
    const validated = AutomationExecutionSchema.parse(record);
    await writeJsonAtomic(path.join(this.historyRoot, `${validated.id}.json`), validated, { mode: 0o600 });
  }

  async #withTimeout(promise, timeoutMs, controller) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new AutomationExecutionError("ACTION_TIMEOUT", "Action exceeded its execution deadline");
        controller.abort(error);
        reject(error);
      }, timeoutMs);
      timer.unref?.();
    });
    try { return await Promise.race([promise, timeout]); }
    finally { clearTimeout(timer); }
  }
}
