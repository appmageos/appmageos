import { createHash } from "node:crypto";
import { parseDocument, stringify } from "yaml";

const FRONTMATTER_PATTERN = /^---(?:\r?\n)([\s\S]*?)(?:\r?\n)---(?:\r?\n|$)/u;

export class ProjectFormatError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ProjectFormatError";
    this.code = "INVALID_PROJECT_FILE";
    this.details = details;
  }
}

export function revisionOf(content) {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

export function parseMarkdownRecord(content, schema, source = "<memory>") {
  if (typeof content !== "string") {
    throw new ProjectFormatError("Project Markdown content must be text", { source });
  }
  const match = FRONTMATTER_PATTERN.exec(content.replace(/^\uFEFF/u, ""));
  if (!match) {
    throw new ProjectFormatError("Project Markdown requires YAML frontmatter", { source });
  }
  let yamlDocument = parseDocument(match[1], { prettyErrors: true, uniqueKeys: true });
  if (yamlDocument.errors.length > 0) {
    // The original pm.sh emitted unquoted top-level titles containing `: `.
    // Accept that historical shape without weakening nested YAML parsing.
    const repaired = match[1].split(/\r?\n/u).map(line => {
      const legacy = /^(title|description):\s+(.+)$/u.exec(line);
      if (!legacy || !legacy[2].includes(":")) return line;
      return `${legacy[1]}: ${JSON.stringify(legacy[2])}`;
    }).join("\n");
    yamlDocument = parseDocument(repaired, { prettyErrors: true, uniqueKeys: true });
  }
  if (yamlDocument.errors.length > 0) {
    throw new ProjectFormatError("Project Markdown contains invalid YAML", {
      source,
      errors: yamlDocument.errors.map(error => error.message)
    });
  }
  const parsed = schema.safeParse(yamlDocument.toJS());
  if (!parsed.success) {
    throw new ProjectFormatError("Project Markdown frontmatter failed validation", {
      source,
      issues: parsed.error.issues
    });
  }
  return {
    metadata: parsed.data,
    body: content.slice(match[0].length),
    revision: revisionOf(content)
  };
}

export function serializeMarkdownRecord(metadata, body, schema) {
  const parsed = schema.safeParse(metadata);
  if (!parsed.success) {
    throw new ProjectFormatError("Project Markdown frontmatter failed validation", {
      issues: parsed.error.issues
    });
  }
  const yaml = stringify(parsed.data, { lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n${typeof body === "string" ? body : ""}`;
}
