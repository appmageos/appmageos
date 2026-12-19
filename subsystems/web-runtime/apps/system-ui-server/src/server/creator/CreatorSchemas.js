import { z } from "../../../../user-session-server/src/runtime-kit/index.js";

export const CREATOR_SCHEMA_VERSION = 1;
export const CREATOR_ARTIFACT_KINDS = [
  "web-app", "framework-component", "static-site", "docs-site", "browser-game",
  "visual-asset", "audio-asset", "theme", "applet", "widget",
  "config-profile", "automation", "extension", "project-template"
];
export const CREATOR_PHASES = ["discover", "design", "build", "test", "package", "share"];

const Identifier = z.string().min(1).max(240).regex(/^[a-z0-9][a-z0-9._-]*$/u);
const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const ArtifactKind = z.enum(CREATOR_ARTIFACT_KINDS);

export const CreatorProjectManifestSchema = z.object({
  schemaVersion: z.literal(CREATOR_SCHEMA_VERSION),
  id: Identifier,
  title: z.string().min(1).max(300),
  version: z.string().min(1).max(80),
  artifacts: z.array(z.object({ kind: ArtifactKind, entrypoint: z.string().min(1).max(1000), targets: z.array(z.string()).min(1) })).min(1),
  framework: z.object({ id: Identifier, version: z.string().min(1).max(80) }),
  licenses: z.array(z.string().min(1).max(160)).min(1),
  permissions: z.array(Identifier),
  architectures: z.array(z.enum(["x86_64", "aarch64", "any"])).min(1),
  routines: z.object({ build: Identifier, test: Identifier, package: Identifier }),
  documentation: z.array(z.string().min(1).max(1000)).min(1),
  sharing: z.object({ allowedProviders: z.array(Identifier).default([]), defaultVisibility: z.enum(["private", "unlisted", "public"]) })
}).strict();

export const CreatorAssetMetadataSchema = z.object({
  schemaVersion: z.literal(CREATOR_SCHEMA_VERSION),
  id: Identifier,
  kind: z.enum(["icon", "wallpaper", "theme", "illustration", "sprite", "audio", "video", "font", "localization"]),
  role: z.string().min(1).max(300),
  format: z.string().min(1).max(80),
  variants: z.array(z.object({ path: z.string().min(1).max(1000), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(), density: z.number().positive().optional(), locale: z.string().optional() })).min(1),
  optimization: z.object({ tool: z.string().min(1), version: z.string().min(1), settings: z.record(z.unknown()) }).optional(),
  provenance: z.object({ kind: z.enum(["created", "generated", "imported"]), source: z.string().max(2000).optional(), generator: z.string().max(300).optional(), promptDigest: Digest.optional() }),
  license: z.string().min(1).max(300),
  attribution: z.string().max(2000).optional(),
  digest: Digest
}).strict();

export const CreatorProvenanceSchema = z.object({
  schemaVersion: z.literal(CREATOR_SCHEMA_VERSION),
  subject: z.array(z.object({ name: z.string().min(1), digest: Digest })).min(1),
  builder: z.object({ id: Identifier, version: z.string().min(1) }),
  invocation: z.object({ routine: Identifier, planDigest: Digest, parametersDigest: Digest }),
  materials: z.array(z.object({ uri: z.string().min(1), digest: Digest })),
  startedAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }),
  reproducible: z.boolean()
}).strict();

export const CreatorPackageManifestSchema = z.object({
  schemaVersion: z.literal(CREATOR_SCHEMA_VERSION),
  id: Identifier,
  version: z.string().min(1).max(80),
  artifacts: z.array(z.object({ path: z.string().min(1).max(1000), digest: Digest, size: z.number().int().nonnegative() })).min(1),
  compatibility: z.object({ appmage: z.string().min(1), architectures: z.array(z.string()).min(1) }),
  permissions: z.array(Identifier),
  effects: z.array(z.string()),
  licenses: z.array(z.string()).min(1),
  sbom: z.object({ path: z.string().min(1), digest: Digest }),
  provenance: z.object({ path: z.string().min(1), digest: Digest }),
  documentation: z.array(z.string()).min(1),
  signature: z.object({ algorithm: z.string(), keyId: z.string(), value: z.string() }).optional(),
  migration: z.object({ from: z.array(z.string()), routine: Identifier.optional(), rollback: z.string().min(1), retainedUserData: z.array(z.string()) })
}).strict();

export const CreatorContextPackSchema = z.object({
  schemaVersion: z.literal(CREATOR_SCHEMA_VERSION),
  projectId: Identifier,
  phase: z.enum(CREATOR_PHASES),
  taskId: z.string().optional(),
  artifactContracts: z.array(z.object({ kind: ArtifactKind, version: z.string(), digest: Digest })),
  guideIds: z.array(Identifier),
  sourceMaps: z.array(z.string()),
  allowedActions: z.array(z.string().min(3).max(300).regex(/^(system|user|project):[a-z0-9][a-z0-9._-]*$/u)),
  blockers: z.array(z.object({ code: Identifier, message: z.string(), source: z.string() })),
  nextChecks: z.array(z.object({ command: z.string(), expected: z.string() })),
  decisions: z.array(z.object({ id: Identifier, value: z.unknown(), source: z.string() })),
  digest: Digest
}).strict();

const CoverageEvidenceSchema = z.object({
  discovery: z.string().nullable(),
  schema: z.string().nullable(),
  action: z.string().nullable(),
  guide: z.string().nullable(),
  source: z.string().nullable(),
  tests: z.string().nullable(),
  permissions: z.string().nullable(),
  releaseImage: z.string().nullable()
}).strict();

export const CreatorCoverageMatrixSchema = z.object({
  schemaVersion: z.literal(CREATOR_SCHEMA_VERSION),
  release: z.string().min(1),
  maturity: z.enum(["draft", "reviewed", "frozen"]),
  artifactKinds: z.array(z.object({ kind: ArtifactKind, status: z.enum(["supported", "preview", "planned", "unsupported"]), notes: z.string() })),
  jobs: z.array(z.object({
    id: Identifier,
    artifactKind: ArtifactKind,
    phase: z.enum(CREATOR_PHASES),
    priority: z.enum(["essential", "advanced", "diagnostic", "unsupported"]),
    status: z.enum(["planned", "partial", "implemented", "verified", "unsupported"]),
    evidence: CoverageEvidenceSchema
  })).superRefine((jobs, context) => {
    const ids = new Set();
    for (const [index, job] of jobs.entries()) {
      if (ids.has(job.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate creator job: ${job.id}`, path: [index, "id"] });
      ids.add(job.id);
    }
  })
}).strict();

export const CREATOR_SCHEMAS = Object.freeze({
  project: CreatorProjectManifestSchema,
  asset: CreatorAssetMetadataSchema,
  provenance: CreatorProvenanceSchema,
  package: CreatorPackageManifestSchema,
  context: CreatorContextPackSchema,
  coverage: CreatorCoverageMatrixSchema
});
