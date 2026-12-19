import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import Ajv2020 from "ajv/dist/2020.js";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import {
  AUTOMATION_NAMESPACES,
  AUTOMATION_SCHEMAS,
  AutomationActionSchema,
  AutomationCatalogManifestSchema,
  AutomationPlanSchema,
  AutomationRoutineSchema,
  AutomationScheduleSchema
} from "./AutomationSchemas.js";
import { buildSchemaCatalog } from "../shared/SchemaCatalog.js";

const MAX_ARTIFACT_BYTES = 1024 * 1024;
const DEFAULT_PLAN_TTL_MS = 5 * 60 * 1000;
const NAMESPACE_PRECEDENCE = ["project", "user", "system"];

export class AutomationCatalogError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AutomationCatalogError";
    this.code = code;
    this.details = details;
  }
}

export const digestOf = content => `sha256:${createHash("sha256").update(content).digest("hex")}`;
const assertValidUnicode = value => {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new AutomationCatalogError("INVALID_CANONICAL_JSON", "Canonical JSON cannot contain an unpaired Unicode surrogate");
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new AutomationCatalogError("INVALID_CANONICAL_JSON", "Canonical JSON cannot contain an unpaired Unicode surrogate");
    }
  }
};
export const canonicalJson = value => {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(",")}]`;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map(key => {
      assertValidUnicode(key);
      return `${JSON.stringify(key)}:${canonicalJson(value[key])}`;
    }).join(",")}}`;
  }
  if (typeof value === "string") assertValidUnicode(value);
  const encoded = JSON.stringify(value);
  if (encoded === undefined || (typeof value === "number" && !Number.isFinite(value))) {
    throw new AutomationCatalogError("INVALID_ARGUMENT", "Automation plan values must be finite JSON values");
  }
  return encoded;
};

export default class AutomationCatalogService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    const home = config.home || os.homedir();
    if (!path.isAbsolute(home) || (config.systemRoot && !path.isAbsolute(config.systemRoot))
      || (config.userRoot && !path.isAbsolute(config.userRoot))) {
      throw new AutomationCatalogError("INVALID_STORAGE_ROOT", "Automation home and explicit catalog roots must be absolute paths");
    }
    const dataHome = path.isAbsolute(process.env.XDG_DATA_HOME || "")
      ? process.env.XDG_DATA_HOME : path.join(home, ".local", "share");
    this.roots = {
      system: path.resolve(config.systemRoot || "/usr/share/appmage/automation"),
      user: path.resolve(config.userRoot || path.join(dataHome, "appmage", "automation"))
    };
    this.projectRootResolver = config.projectRootResolver || (appServer ? async () => {
      const projects = await appServer.getService("ProjectWorkspaceService");
      const workspaces = await projects.listWorkspaces();
      return workspaces.projects.find(project => project.id === workspaces.activeProject)?.projectRoot || null;
    } : null);
    this.ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: false });
    this.validators = new Map();
    this.namespaceCache = new Map();
    this.uid = Number(config.uid ?? (typeof process.getuid === "function" ? process.getuid() : os.userInfo().uid));
  }

  capabilities() {
    return {
      schemaVersion: 1,
      namespaces: AUTOMATION_NAMESPACES,
      precedence: NAMESPACE_PRECEDENCE,
      discovery: true,
      planning: { action: true, routine: false, mutatesState: false },
      execution: false,
      recording: false,
      schedules: { discovery: true, activation: false, execution: false },
      systemMutable: false
    };
  }

  schemas(name) { return buildSchemaCatalog(AUTOMATION_SCHEMAS, name); }

  async list(options = {}) {
    const namespaces = options.namespace ? [this.#namespace(options.namespace)] : NAMESPACE_PRECEDENCE;
    const artifacts = [];
    const warnings = [];
    for (const namespace of namespaces) {
      try { artifacts.push(...await this.#loadNamespace(namespace)); } catch (error) {
        if (error.code === "CATALOG_NOT_FOUND") warnings.push({ namespace, code: error.code, message: error.message });
        else throw error;
      }
    }
    const filtered = artifacts.filter(item =>
      (!options.kind || item.kind === options.kind)
      && (!options.effect || item.artifact.effect === options.effect || item.artifact.effects?.includes(options.effect))
      && (!options.app || item.artifact.owner?.app === options.app)
      && (!options.maturity || item.artifact.maturity === options.maturity)
    );
    const ordered = filtered.sort((left, right) => {
      const namespaceOrder = NAMESPACE_PRECEDENCE.indexOf(left.namespace) - NAMESPACE_PRECEDENCE.indexOf(right.namespace);
      return namespaceOrder || left.id.localeCompare(right.id) || left.version.localeCompare(right.version);
    });
    const limit = Math.min(Math.max(Number(options.limit) || 10, 1), 100);
    const cursor = this.#decodeCursor(options.cursor, this.#cursorScope(options));
    const start = cursor ? ordered.findIndex(item => this.#catalogKey(item) > cursor) : 0;
    const offset = start < 0 ? ordered.length : start;
    const page = ordered.slice(offset, offset + limit);
    return {
      artifacts: page.map(item => this.#summary(item)),
      nextCursor: offset + page.length < ordered.length && page.length > 0
        ? this.#encodeCursor(this.#catalogKey(page.at(-1)), this.#cursorScope(options))
        : null,
      total: ordered.length,
      limit,
      warnings
    };
  }

  async describe(reference) {
    const explicit = /^([^:]+):(.+)$/u.exec(reference);
    if (explicit) {
      const namespace = this.#namespace(explicit[1]);
      const match = (await this.#loadNamespace(namespace)).find(item => item.id === explicit[2]);
      if (!match) throw new AutomationCatalogError("ARTIFACT_NOT_FOUND", `Automation artifact not found: ${reference}`);
      return { ...match, resolution: { explicit: true, shadowed: [] } };
    }
    const matches = [];
    for (const namespace of NAMESPACE_PRECEDENCE) {
      try {
        const match = (await this.#loadNamespace(namespace)).find(item => item.id === reference);
        if (match) matches.push(match);
      } catch (error) {
        if (error.code !== "CATALOG_NOT_FOUND") throw error;
      }
    }
    if (matches.length === 0) throw new AutomationCatalogError("ARTIFACT_NOT_FOUND", `Automation artifact not found: ${reference}`);
    return {
      ...matches[0],
      resolution: {
        explicit: false,
        shadowed: matches.slice(1).map(item => `${item.namespace}:${item.id}`)
      }
    };
  }

  async search(query, options = {}) {
    const needle = String(query || "").trim().toLocaleLowerCase();
    if (needle.length < 2 || needle.length > 160) throw new AutomationCatalogError("INVALID_ARGUMENT", "Search query must contain 2-160 characters");
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100);
    const matches = [];
    let cursor = options.cursor || null;
    let stoppedAtLimit = false;
    let scanned = 0;
    let total = 0;
    const warnings = [];
    do {
      const catalog = await this.list({ ...options, cursor, limit: 100 });
      total = catalog.total;
      warnings.push(...catalog.warnings);
      for (const item of catalog.artifacts) {
        scanned += 1;
        if (`${item.id}\n${item.title || ""}\n${item.description}`.toLocaleLowerCase().includes(needle)) matches.push(item);
        if (matches.length >= limit) {
          cursor = this.#encodeCursor(this.#catalogKey(item), this.#cursorScope(options));
          stoppedAtLimit = true;
          break;
        }
      }
      if (!stoppedAtLimit) cursor = catalog.nextCursor;
    } while (cursor && !stoppedAtLimit && scanned < 2000);
    return {
      artifacts: matches,
      nextCursor: cursor,
      total,
      scanned,
      warnings
    };
  }

  async plan(reference, parameters = {}, environment = {}) {
    if (!parameters || Array.isArray(parameters) || typeof parameters !== "object") {
      throw new AutomationCatalogError("INVALID_ARGUMENT", "Automation parameters must be a JSON object");
    }
    this.namespaceCache.clear();
    const subject = await this.describe(reference);
    if (subject.kind !== "action") {
      const code = subject.kind === "routine" ? "ROUTINE_PLANNING_UNAVAILABLE" : "SCHEDULE_PLANNING_UNAVAILABLE";
      throw new AutomationCatalogError(code, `${subject.kind === "routine" ? "Routine" : "Schedule"} planning is not available in this build`);
    }
    const schema = subject.kind === "action" ? subject.artifact.inputSchema : subject.artifact.parameters;
    this.#validateParameters(subject, schema, parameters);

    const resolvedActions = [subject];

    const capabilities = [...new Set([
      ...(subject.artifact.capabilities || []),
      ...resolvedActions.flatMap(action => action.artifact.capabilities || [])
    ])].sort();
    const availableCapabilities = [...new Set(environment.capabilities || [])].sort();
    const missingCapabilities = capabilities.filter(capability => !availableCapabilities.includes(capability));
    if (missingCapabilities.length > 0) {
      throw new AutomationCatalogError("CAPABILITY_UNAVAILABLE", "Required automation capabilities are unavailable", { missingCapabilities });
    }
    const effects = [...new Set([
      ...(subject.kind === "action" ? [subject.artifact.effect] : subject.artifact.effects),
      ...resolvedActions.map(action => action.artifact.effect)
    ])].sort();
    const permissions = [...new Set([
      ...(subject.artifact.permissions || []),
      ...resolvedActions.flatMap(action => action.artifact.permissions || [])
    ])].sort();
    const maximumCalls = 1;
    const maximumDurationMs = subject.artifact.timeout.maximumMs;
    const now = Number.isFinite(environment.nowMs) ? environment.nowMs : Date.now();
    const surface = environment.surface;
    if (subject.artifact.implementation.adapter === "semantic-ui" && !surface) {
      throw new AutomationCatalogError("SURFACE_BINDING_REQUIRED", "Semantic UI actions require an exact surface binding");
    }
    const targetFingerprint = surface
      ? digestOf(canonicalJson({ handler: environment.targetFingerprint || "semantic-ui", surface }))
      : (environment.targetFingerprint || "service");
    if (targetFingerprint.length > 1000) throw new AutomationCatalogError("INVALID_ARGUMENT", "Target fingerprint exceeds 1,000 characters");
    if (!availableCapabilities.every(capability => typeof capability === "string" && /^[a-z0-9][a-z0-9._-]{2,239}$/u.test(capability))) {
      throw new AutomationCatalogError("INVALID_ARGUMENT", "Observed capabilities must be stable automation identifiers");
    }
    const capabilityDigest = digestOf(canonicalJson(availableCapabilities));
    const actionBindings = [...new Map(resolvedActions.map(action => [`${action.namespace}:${action.id}:${action.version}:${action.digest}`, {
      namespace: action.namespace, id: action.id, version: action.version, digest: action.digest
    }])).values()];
    const planCore = {
      schemaVersion: 1,
      kind: "plan",
      subject: { namespace: subject.namespace, kind: subject.kind, id: subject.id, version: subject.version, digest: subject.digest },
      actions: actionBindings,
      parameters,
      executionContext: { uid: this.uid, ...(surface ? { surface } : {}) },
      capabilityDigest,
      targetFingerprint,
      effects,
      permissions,
      maximumCalls,
      // Reviewable two-phase plans need enough time to cross a CLI/UI approval
      // boundary. Runtime execution is still independently capped by the
      // action's maximum timeout.
      deadline: new Date(now + DEFAULT_PLAN_TTL_MS).toISOString()
    };
    const identity = digestOf(canonicalJson(planCore));
    return AutomationPlanSchema.parse({ ...planCore, id: `plan.${identity.slice(7, 23)}`, digest: identity });
  }

  async doctor() {
    this.namespaceCache.clear();
    const findings = [];
    for (const namespace of NAMESPACE_PRECEDENCE) {
      try { await this.#loadNamespace(namespace); } catch (error) {
        findings.push({ namespace, code: error.code || "INVALID_CATALOG", message: error.message, details: error.details || {} });
      }
    }
    return { ok: findings.every(finding => finding.code === "CATALOG_NOT_FOUND"), findings };
  }

  #validateParameters(subject, schema, parameters) {
    const cacheKey = `${subject.digest}:${subject.kind}`;
    let validate = this.validators.get(cacheKey);
    try {
      if (!validate) {
        validate = this.ajv.compile(schema);
        this.validators.set(cacheKey, validate);
      }
    } catch (error) {
      throw new AutomationCatalogError("INVALID_PARAMETER_SCHEMA", `Cannot compile parameter schema for ${subject.id}`, { message: error.message });
    }
    if (!validate(parameters)) {
      throw new AutomationCatalogError("PARAMETER_VALIDATION_FAILED", `Parameters do not match ${subject.id}`, {
        issues: (validate.errors || []).map(issue => ({ instancePath: issue.instancePath, keyword: issue.keyword, message: issue.message }))
      });
    }
  }

  #catalogKey(item) {
    return `${String(NAMESPACE_PRECEDENCE.indexOf(item.namespace)).padStart(2, "0")}:${item.id}:${item.version}:${item.kind}`;
  }

  #summary(item) {
    return {
      reference: `${item.namespace}:${item.id}`,
      namespace: item.namespace,
      kind: item.kind,
      id: item.id,
      version: item.version,
      digest: item.digest,
      title: item.artifact.title || null,
      description: item.artifact.description,
      maturity: item.artifact.maturity,
      owner: item.artifact.owner || null,
      effects: item.kind === "action" ? [item.artifact.effect] : item.artifact.effects,
      permissions: item.artifact.permissions,
      capabilities: item.artifact.capabilities || []
    };
  }

  #cursorScope(options) {
    return canonicalJson({ namespace: options.namespace || null, kind: options.kind || null, effect: options.effect || null, app: options.app || null, maturity: options.maturity || null });
  }

  #encodeCursor(after, scope) {
    return Buffer.from(JSON.stringify({ v: 1, scope, after }), "utf8").toString("base64url");
  }

  #decodeCursor(value, scope) {
    if (!value) return null;
    try {
      const decoded = JSON.parse(Buffer.from(String(value), "base64url").toString("utf8"));
      if (decoded.v !== 1 || decoded.scope !== scope || typeof decoded.after !== "string") throw new Error("cursor fields");
      return decoded.after;
    } catch {
      throw new AutomationCatalogError("INVALID_CURSOR", "Automation catalog cursor is invalid");
    }
  }

  async #loadNamespace(namespace) {
    const configuredRoot = await this.#rootFor(namespace);
    let root;
    try { root = await realpath(configuredRoot); } catch (error) {
      if (error.code === "ENOENT") throw new AutomationCatalogError("CATALOG_NOT_FOUND", `${namespace}: automation catalog is not installed`);
      throw error;
    }
    const manifestPath = path.join(root, "manifest.yaml");
    let manifestContent;
    try { manifestContent = await this.#readBounded(manifestPath); } catch (error) {
      if (error.code === "ENOENT") throw new AutomationCatalogError("CATALOG_NOT_FOUND", `${namespace}: automation catalog manifest is not installed`);
      throw error;
    }
    const manifestDigest = digestOf(manifestContent);
    const cached = this.namespaceCache.get(namespace);
    if (cached?.root === root && cached.manifestDigest === manifestDigest) return cached.artifacts;
    let manifest;
    try { manifest = AutomationCatalogManifestSchema.parse(parseYaml(manifestContent)); } catch (error) {
      throw new AutomationCatalogError("INVALID_CATALOG", `${namespace}: catalog manifest is invalid`, { issues: error.issues || [error.message] });
    }
    if (manifest.namespace !== namespace) throw new AutomationCatalogError("NAMESPACE_MISMATCH", `Catalog declares ${manifest.namespace}: but is mounted as ${namespace}:`);
    const actualRevision = digestOf(canonicalJson(manifest.artifacts));
    if (manifest.revision !== actualRevision) {
      throw new AutomationCatalogError("CATALOG_REVISION_MISMATCH", `${namespace}: catalog revision does not match its artifact index`, { expected: manifest.revision, actual: actualRevision });
    }

    const seen = new Set();
    const artifacts = [];
    for (const entry of manifest.artifacts) {
      const key = `${entry.kind}:${entry.id}:${entry.version}`;
      if (seen.has(key)) throw new AutomationCatalogError("DUPLICATE_ARTIFACT", `Duplicate catalog artifact: ${key}`);
      seen.add(key);
      const artifactPath = await realpath(path.join(root, entry.path));
      this.#assertContained(root, artifactPath);
      const content = await this.#readBounded(artifactPath);
      const actualDigest = digestOf(content);
      if (actualDigest !== entry.digest) throw new AutomationCatalogError("DIGEST_MISMATCH", `Catalog artifact changed: ${entry.path}`, { expected: entry.digest, actual: actualDigest });
      let decoded;
      try { decoded = entry.path.endsWith(".json") ? JSON.parse(content) : parseYaml(content); } catch (error) {
        throw new AutomationCatalogError("INVALID_ARTIFACT", `Cannot parse catalog artifact: ${entry.path}`, { message: error.message });
      }
      const schemas = { action: AutomationActionSchema, routine: AutomationRoutineSchema, schedule: AutomationScheduleSchema };
      const artifact = schemas[entry.kind].parse(decoded);
      if (artifact.id !== entry.id || artifact.version !== entry.version) throw new AutomationCatalogError("MANIFEST_ARTIFACT_MISMATCH", `Catalog metadata differs from artifact: ${entry.path}`);
      artifacts.push({ namespace, kind: entry.kind, id: entry.id, version: entry.version, digest: entry.digest, path: artifactPath, artifact });
    }
    this.namespaceCache.set(namespace, { root, manifestDigest, artifacts });
    return artifacts;
  }

  async #rootFor(namespace) {
    if (namespace !== "project") return this.roots[namespace];
    if (!this.projectRootResolver) throw new AutomationCatalogError("CATALOG_NOT_FOUND", "project: automation catalog has no active Projects context");
    const projectRoot = await this.projectRootResolver();
    if (!projectRoot) throw new AutomationCatalogError("CATALOG_NOT_FOUND", "project: automation catalog has no active Projects context");
    return path.join(projectRoot, "automation");
  }

  #namespace(namespace) {
    if (!AUTOMATION_NAMESPACES.includes(namespace)) throw new AutomationCatalogError("INVALID_NAMESPACE", `Unknown automation namespace: ${namespace}`);
    return namespace;
  }

  async #readBounded(filePath) {
    const info = await stat(filePath);
    if (!info.isFile()) throw new AutomationCatalogError("UNSUPPORTED_FILE", "Automation catalog entry is not a regular file");
    if (info.size > MAX_ARTIFACT_BYTES) throw new AutomationCatalogError("ARTIFACT_TOO_LARGE", "Automation catalog entry exceeds 1 MiB");
    return readFile(filePath, "utf8");
  }

  #assertContained(root, candidate) {
    const relative = path.relative(root, candidate);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return;
    throw new AutomationCatalogError("PATH_OUTSIDE_CATALOG", "Automation artifact escapes its catalog root");
  }
}
