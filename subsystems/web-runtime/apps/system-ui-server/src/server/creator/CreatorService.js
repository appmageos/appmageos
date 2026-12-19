import path from "node:path";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CREATOR_PHASES, CREATOR_SCHEMAS, CreatorContextPackSchema, CreatorCoverageMatrixSchema } from "./CreatorSchemas.js";
import { buildSchemaCatalog } from "../shared/SchemaCatalog.js";

const DEFAULT_COVERAGE_PATH = "/usr/share/appmage/creator/coverage.yaml";
const MAX_COVERAGE_BYTES = 512 * 1024;

export class CreatorError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "CreatorError";
    this.code = code;
    this.details = details;
  }
}

export default class CreatorService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.coveragePath = path.resolve(config.coveragePath || DEFAULT_COVERAGE_PATH);
  }

  capabilities() {
    return {
      schemaVersion: 1,
      discovery: true,
      schemas: true,
      inventory: true,
      diagnostics: true,
      contextPacks: true,
      scaffold: false,
      test: false,
      build: false,
      package: false,
      sharePlan: false,
      shareSubmit: false
    };
  }

  schemas(name) { return buildSchemaCatalog(CREATOR_SCHEMAS, name); }

  async inventory(options = {}) {
    const coverage = await this.#coverage();
    const kind = options.kind || null;
    const phase = options.phase || null;
    const status = options.status || null;
    const jobs = coverage.jobs.filter(job => (!kind || job.artifactKind === kind) && (!phase || job.phase === phase) && (!status || job.status === status));
    const limit = Math.min(Math.max(Number(options.limit) || 25, 1), 100);
    return {
      release: coverage.release,
      maturity: coverage.maturity,
      artifactKinds: kind ? coverage.artifactKinds.filter(item => item.kind === kind) : coverage.artifactKinds,
      jobs: jobs.slice(0, limit),
      totalJobs: jobs.length,
      truncated: jobs.length > limit
    };
  }

  async context({ projectId, phase, taskId, artifactKind } = {}) {
    if (!CREATOR_PHASES.includes(phase)) throw new CreatorError("INVALID_CREATOR_PHASE", `Unknown creator phase: ${phase || "(missing)"}`);
    const projects = await this.appServer.getService("ProjectWorkspaceService");
    const workspaces = await projects.listWorkspaces();
    const resolvedProjectId = projectId || workspaces.activeProject;
    if (!resolvedProjectId) throw new CreatorError("NO_ACTIVE_PROJECT", "No active Projects workspace; specify projectId or activate one first");
    const workspace = workspaces.projects.find(item => item.id === resolvedProjectId);
    if (!workspace) throw new CreatorError("PROJECT_NOT_FOUND", `Project ${resolvedProjectId} is not registered`);
    if (taskId) await projects.readTask(resolvedProjectId, taskId);

    const coverage = await this.#coverage();
    if (artifactKind && !coverage.artifactKinds.some(item => item.kind === artifactKind)) {
      throw new CreatorError("INVALID_ARTIFACT_KIND", `Unknown creator artifact kind: ${artifactKind}`);
    }
    const relevantJobs = coverage.jobs.filter(job => job.phase === phase && (!artifactKind || job.artifactKind === artifactKind));
    const schemaCatalog = this.schemas("project").schemas.project;
    const schemaDigest = `sha256:${createHash("sha256").update(JSON.stringify(schemaCatalog)).digest("hex")}`;

    let actionSummaries = [];
    try {
      const automation = await this.appServer.getService("AutomationCatalogService");
      const listed = await automation.list({ kind: "action", limit: 100 });
      actionSummaries = listed.artifacts.filter(action => {
        if (!artifactKind) return action.namespace === "project";
        const haystack = `${action.id} ${action.title || ""} ${action.description || ""} ${action.owner?.app || ""}`.toLocaleLowerCase();
        const terms = artifactKind === "browser-game" ? ["experience", "game", "asset"] : [artifactKind, "creator"];
        return terms.some(term => haystack.includes(term));
      }).slice(0, 20);
    } catch (error) {
      if (!['CATALOG_NOT_FOUND', 'ARTIFACT_NOT_FOUND'].includes(error.code)) throw error;
    }

    const blockers = relevantJobs
      .filter(job => job.status !== "verified")
      .map(job => ({
        code: job.id,
        message: `${job.id} is ${job.status}; do not claim it is installed or verified.`,
        source: "creator.coverage"
      }));
    const nextChecks = [
      { command: `os-cfg projects context --json`, expected: `active or explicit project ${resolvedProjectId} is registered` },
      { command: `os-cfg create inventory${artifactKind ? ` --kind ${artifactKind}` : ""} --phase ${phase} --json`, expected: "jobs and evidence match this context pack" },
      { command: "os-cfg automate capabilities --json", expected: "required action planning/execution capabilities are explicit" }
    ];
    const core = {
      schemaVersion: 1,
      projectId: resolvedProjectId,
      phase,
      ...(taskId ? { taskId } : {}),
      artifactContracts: artifactKind ? [{ kind: artifactKind, version: String(coverage.release), digest: schemaDigest }] : [],
      guideIds: ["agent.create", "agent.automation", "agent.source"],
      sourceMaps: [
        "system-ui:src/server/creator/CreatorService.js",
        "system-ui:src/server/projects/ProjectWorkspaceStore.js",
        "system-ui:src/server/automation/AutomationCatalogService.js"
      ],
      allowedActions: actionSummaries.map(action => action.reference),
      blockers,
      nextChecks,
      decisions: [
        { id: "workspace.kind", value: workspace.kind, source: "projects.workspace" },
        ...(artifactKind ? [{ id: "artifact.kind", value: artifactKind, source: "creator.request" }] : [])
      ]
    };
    const digest = `sha256:${createHash("sha256").update(JSON.stringify(core)).digest("hex")}`;
    return CreatorContextPackSchema.parse({ ...core, digest });
  }

  async doctor() {
    const coverage = await this.#coverage();
    const essential = coverage.jobs.filter(job => job.priority === "essential");
    const blockers = essential.filter(job => job.status !== "verified" || Object.values(job.evidence).some(value => value === null));
    return {
      ok: coverage.maturity === "frozen" && blockers.length === 0,
      release: coverage.release,
      maturity: coverage.maturity,
      essentialJobs: essential.length,
      blockers: blockers.map(job => ({ id: job.id, status: job.status, missingEvidence: Object.entries(job.evidence).filter(([, value]) => value === null).map(([key]) => key) }))
    };
  }

  async #coverage() {
    let canonical;
    try { canonical = await realpath(this.coveragePath); } catch (error) {
      if (error.code === "ENOENT") throw new CreatorError("CREATOR_INVENTORY_UNAVAILABLE", "Installed creator coverage inventory is unavailable");
      throw error;
    }
    const info = await stat(canonical);
    if (!info.isFile() || info.size > MAX_COVERAGE_BYTES) throw new CreatorError("INVALID_CREATOR_INVENTORY", "Creator coverage inventory is not a bounded regular file");
    try { return CreatorCoverageMatrixSchema.parse(parseYaml(await readFile(canonical, "utf8"))); } catch (error) {
      throw new CreatorError("INVALID_CREATOR_INVENTORY", "Creator coverage inventory is invalid", { issues: error.issues || [error.message] });
    }
  }
}
