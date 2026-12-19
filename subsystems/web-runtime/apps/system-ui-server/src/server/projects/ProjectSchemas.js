import { z } from "../../../../user-session-server/src/runtime-kit/index.js";

export const PROJECT_SCHEMA_VERSION = 1;
export const TASK_STATUSES = ["backlog", "in-progress", "done"];

const IdentifierSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
const DocumentIdentifierSchema = z.string().min(1).max(500).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u)
  .refine(value => value.split("/").every(segment => segment !== "." && segment !== ".." && segment.length > 0), "Invalid document path");
const DateTimeSchema = z.string().refine(
  value => /^\d{4}-\d{2}-\d{2}$/u.test(value) || !Number.isNaN(Date.parse(value)),
  "Expected an ISO date or date-time"
);

export const ProjectReferenceSchema = z.string().min(1).max(1000).refine(value => {
  const match = /^(?:project:[A-Za-z0-9][A-Za-z0-9._-]*\/(?:task|document|milestone|procedure|routine|schedule|artifact)|folder:[A-Za-z0-9][A-Za-z0-9._-]*)\/(.+)$/u.exec(value);
  return Boolean(match && match[1].split("/").every(segment => segment && segment !== "." && segment !== ".."));
}, "Expected a project:<project>/<type>/<id> or folder:<folder>/<relative-path> reference without traversal");

export const AssociatedFolderSchema = z.object({
  id: IdentifierSchema,
  label: z.string().min(1).max(240),
  path: z.string().min(1).max(4096),
  purpose: z.string().max(1000).optional(),
  access: z.enum(["read-only", "read-write"]).default("read-write"),
  created: DateTimeSchema
}).strict();

export const ProjectDescriptorSchema = z.object({
  schemaVersion: z.number().int().positive().default(PROJECT_SCHEMA_VERSION),
  id: IdentifierSchema,
  title: z.string().min(1).max(240),
  description: z.string().max(4000).optional(),
  created: DateTimeSchema.optional(),
  updated: DateTimeSchema.optional()
}).passthrough();

export const WorkspaceRegistrationSchema = z.object({
  id: IdentifierSchema,
  title: z.string().min(1).max(240),
  kind: z.enum(["managed", "registered"]),
  root: z.string().min(1),
  projectRoot: z.string().min(1),
  associatedFolders: z.array(AssociatedFolderSchema).max(100).default([]),
  created: DateTimeSchema,
  updated: DateTimeSchema
}).passthrough();

export const WorkspaceIndexSchema = z.object({
  schemaVersion: z.literal(PROJECT_SCHEMA_VERSION),
  activeProject: IdentifierSchema.nullable().default(null),
  projects: z.array(WorkspaceRegistrationSchema).default([])
}).passthrough();

export const TaskFrontmatterSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  id: IdentifierSchema,
  title: z.string().min(1).max(500),
  status: z.string().min(1).max(80),
  type: z.string().max(80).optional(),
  priority: z.string().max(80).optional(),
  parent: IdentifierSchema.nullish(),
  dependencies: z.array(IdentifierSchema).default([]),
  assignees: z.array(z.string().min(1).max(160)).default([]),
  milestone: z.union([IdentifierSchema, z.number().finite().nonnegative()]).nullish(),
  tags: z.array(z.string().min(1).max(80)).default([]),
  created: DateTimeSchema.optional(),
  updated: DateTimeSchema.optional(),
  completed: DateTimeSchema.nullish(),
  archived: z.boolean().default(false)
}).passthrough();

export const DocumentFrontmatterSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  id: DocumentIdentifierSchema.optional(),
  title: z.string().min(1).max(500),
  description: z.string().max(4000).optional(),
  guide: z.string().max(120).optional(),
  type: z.string().max(120).optional(),
  version: z.union([z.string(), z.number()]).optional(),
  created: DateTimeSchema.optional(),
  updated: DateTimeSchema.optional(),
  tags: z.array(z.string().min(1).max(80)).default([]),
  links: z.array(z.string().min(1).max(1000)).default([])
}).passthrough();

export const MilestoneFrontmatterSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  id: IdentifierSchema,
  title: z.string().min(1).max(500),
  status: z.string().min(1).max(80).default("planned"),
  target: z.string().max(80).optional(),
  created: DateTimeSchema.optional(),
  updated: DateTimeSchema.optional()
}).passthrough();

export const ProcedureFrontmatterSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  id: IdentifierSchema.optional(),
  title: z.string().min(1).max(500),
  version: z.union([z.string(), z.number()]).optional(),
  triggers: z.array(z.string().min(1).max(240)).default([]),
  created: DateTimeSchema.optional(),
  updated: DateTimeSchema.optional()
}).passthrough();

// Compatibility name for repositories created before user-facing procedures
// were distinguished from executable automation routines.
export const WorkflowFrontmatterSchema = ProcedureFrontmatterSchema;

export const TaskCommentFrontmatterSchema = z.object({
  schemaVersion: z.number().int().positive().default(PROJECT_SCHEMA_VERSION),
  id: IdentifierSchema,
  taskId: IdentifierSchema,
  author: z.string().min(1).max(160),
  created: DateTimeSchema
}).passthrough();

export const AttachmentMetadataSchema = z.object({
  schemaVersion: z.number().int().positive().default(PROJECT_SCHEMA_VERSION),
  id: IdentifierSchema,
  filename: z.string().min(1).max(240).regex(/^[A-Za-z0-9][A-Za-z0-9._ -]*$/u),
  mediaType: z.string().min(3).max(160).regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u),
  size: z.number().int().nonnegative(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  created: DateTimeSchema,
  author: z.string().min(1).max(160).optional(),
  description: z.string().max(1000).optional()
}).strict();

export const ActivityRecordSchema = z.object({
  schemaVersion: z.number().int().positive().default(PROJECT_SCHEMA_VERSION),
  id: IdentifierSchema,
  timestamp: DateTimeSchema,
  operation: z.string().min(1).max(160),
  entityType: z.enum(["project", "task", "document", "milestone", "procedure", "workflow", "attachment", "comment"]),
  entityId: z.string().min(1).max(500),
  actor: z.string().min(1).max(160).optional(),
  revision: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional()
}).passthrough();

export const ApiEnvelopeSchema = z.object({
  schemaVersion: z.literal(PROJECT_SCHEMA_VERSION),
  ok: z.boolean(),
  operation: z.string().min(1),
  data: z.unknown().optional(),
  warnings: z.array(z.string()).default([]),
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.record(z.unknown()).optional()
  }).optional()
});

export const PROJECT_ENTITY_SCHEMAS = Object.freeze({
  task: TaskFrontmatterSchema,
  document: DocumentFrontmatterSchema,
  milestone: MilestoneFrontmatterSchema,
  procedure: ProcedureFrontmatterSchema,
  workflow: WorkflowFrontmatterSchema,
  comment: TaskCommentFrontmatterSchema,
  attachment: AttachmentMetadataSchema,
  activity: ActivityRecordSchema
});

export const PROJECT_PUBLIC_SCHEMAS = Object.freeze({
  project: ProjectDescriptorSchema,
  workspace: WorkspaceRegistrationSchema,
  associatedFolder: AssociatedFolderSchema,
  projectReference: ProjectReferenceSchema,
  workspaceIndex: WorkspaceIndexSchema,
  task: TaskFrontmatterSchema,
  comment: TaskCommentFrontmatterSchema,
  document: DocumentFrontmatterSchema,
  milestone: MilestoneFrontmatterSchema,
  procedure: ProcedureFrontmatterSchema,
  workflow: WorkflowFrontmatterSchema,
  attachment: AttachmentMetadataSchema,
  activity: ActivityRecordSchema,
  envelope: ApiEnvelopeSchema
});
