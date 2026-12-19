import path from "node:path";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { DocumentFrontmatterSchema } from "./ProjectSchemas.js";
import { parseMarkdownRecord, revisionOf } from "./ProjectMarkdown.js";
import { ProjectStoreError } from "./ProjectWorkspaceStore.js";

const DEFAULT_ROOT = "/usr/share/doc/appmage/ai-agent";

export class SystemProjectDocumentSource extends BaseClass {
  constructor(appServer, options = {}) {
    super(appServer);
    this.root = path.resolve(options.root || DEFAULT_ROOT);
    this.maxFileBytes = options.maxFileBytes || 2 * 1024 * 1024;
  }

  async list() {
    const { root, manifest } = await this.#loadManifest();
    const documents = [];
    for (const topic of manifest.topics) documents.push(await this.#readTopic(root, manifest, topic));
    return documents;
  }

  async read(reference) {
    const id = String(reference || "").replace(/^system:/u, "");
    const { root, manifest } = await this.#loadManifest();
    const topic = manifest.topics.find(candidate => candidate.id === id || candidate.path === id);
    if (!topic) throw new ProjectStoreError("NOT_FOUND", `System document ${id} was not found`);
    return this.#readTopic(root, manifest, topic);
  }

  async search(query, options = {}) {
    const needle = String(query || "").trim().toLocaleLowerCase();
    if (!needle) throw new ProjectStoreError("INVALID_ARGUMENT", "Search query cannot be empty");
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100);
    return (await this.list()).filter(document =>
      `${document.metadata.title}\n${document.metadata.description || ""}\n${document.body}`.toLocaleLowerCase().includes(needle)
    ).slice(0, limit);
  }

  async listSources() {
    const { manifest } = await this.#loadManifest();
    const sources = [];
    for (const source of manifest.sourceRoots || []) {
      this.#validateSourceRoot(source);
      let canonicalPath = null;
      try { canonicalPath = await realpath(source.path); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      sources.push({ ...source, available: Boolean(canonicalPath), canonicalPath });
    }
    return sources;
  }

  async locateSource(reference) {
    const id = String(reference || "").replace(/^system:/u, "");
    const { manifest } = await this.#loadManifest();
    const topic = manifest.topics.find(candidate => candidate.id === id || candidate.path === id);
    if (!topic) throw new ProjectStoreError("NOT_FOUND", `System topic ${id} was not found`);
    const roots = new Map((await this.listSources()).map(source => [source.id, source]));
    return {
      topic: { id: topic.id, path: topic.path, route: topic.route },
      locations: (topic.sources || []).map(reference => ({
        ...reference,
        rootPath: roots.get(reference.root)?.canonicalPath || roots.get(reference.root)?.path || null,
        available: Boolean(roots.get(reference.root)?.available)
      }))
    };
  }

  async readSource(rootId, relativePath, options = {}) {
    const root = await this.#sourceRoot(rootId);
    const filePath = await this.#sourceFile(root, relativePath);
    const content = await this.#readBounded(filePath);
    const lines = content.split(/\r?\n/u);
    const startLine = Math.min(Math.max(Number(options.startLine) || 1, 1), Math.max(lines.length, 1));
    const lineCount = Math.min(Math.max(Number(options.lineCount) || 120, 1), 200);
    const selected = lines.slice(startLine - 1, startLine - 1 + lineCount);
    return {
      root: root.id,
      path: path.relative(root.canonicalPath, filePath),
      startLine,
      endLine: startLine + Math.max(selected.length - 1, 0),
      totalLines: lines.length,
      truncated: startLine - 1 + selected.length < lines.length,
      content: selected.join("\n")
    };
  }

  async searchSources(query, options = {}) {
    const needle = String(query || "").trim().toLocaleLowerCase();
    if (needle.length < 2 || needle.length > 160) throw new ProjectStoreError("INVALID_ARGUMENT", "Source query must contain 2-160 characters");
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100);
    const roots = options.root ? [await this.#sourceRoot(options.root)] : await this.#availableSourceRoots();
    const matches = [];
    let filesInspected = 0;
    for (const root of roots) {
      const initial = options.path ? await this.#sourceDirectory(root, options.path) : root.canonicalPath;
      const queue = [initial];
      while (queue.length > 0 && matches.length < limit && filesInspected < 2000) {
        const directory = queue.shift();
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isSymbolicLink() || [".git", "node_modules", "target", "dist", ".cache"].includes(entry.name)) continue;
          const candidate = path.join(directory, entry.name);
          if (entry.isDirectory()) { queue.push(candidate); continue; }
          if (!entry.isFile() || !/\.(?:c|css|html|js|json|jsx|md|mjs|py|rs|sh|toml|ts|tsx|yaml|yml)$/iu.test(entry.name)) continue;
          filesInspected += 1;
          let content;
          try {
            const canonical = await realpath(candidate);
            this.#assertContained(root.canonicalPath, canonical);
            content = await this.#readBounded(canonical);
          } catch (error) {
            if (["FILE_TOO_LARGE", "UNSUPPORTED_FILE"].includes(error.code)) continue;
            throw error;
          }
          const lines = content.split(/\r?\n/u);
          for (let index = 0; index < lines.length && matches.length < limit; index += 1) {
            if (!lines[index].toLocaleLowerCase().includes(needle)) continue;
            matches.push({ root: root.id, path: path.relative(root.canonicalPath, candidate), line: index + 1, text: lines[index].slice(0, 500) });
          }
          if (matches.length >= limit || filesInspected >= 2000) break;
        }
      }
      if (matches.length >= limit || filesInspected >= 2000) break;
    }
    return { query, matches, count: matches.length, filesInspected, truncated: matches.length >= limit || filesInspected >= 2000 };
  }

  async #loadManifest() {
    let root;
    try { root = await realpath(this.root); } catch (error) {
      if (error.code === "ENOENT") throw new ProjectStoreError("SYSTEM_DOCS_UNAVAILABLE", "Installed AppMageOS agent documentation is unavailable");
      throw error;
    }
    const manifestPath = path.join(root, "manifest.json");
    const manifest = JSON.parse(await this.#readBounded(manifestPath));
    if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.topics)) {
      throw new ProjectStoreError("INVALID_SYSTEM_DOCS", "Installed agent documentation manifest is invalid");
    }
    if (manifest.sourceRoots !== undefined && !Array.isArray(manifest.sourceRoots)) {
      throw new ProjectStoreError("INVALID_SYSTEM_DOCS", "Installed agent documentation source roots are invalid");
    }
    return { root, manifest };
  }

  async #readTopic(root, manifest, topic) {
    if (!topic || typeof topic.id !== "string" || typeof topic.path !== "string") {
      throw new ProjectStoreError("INVALID_SYSTEM_DOCS", "Installed agent documentation topic is invalid");
    }
    const requested = path.join(root, topic.path);
    const filePath = await realpath(requested);
    const relative = path.relative(root, filePath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new ProjectStoreError("PATH_OUTSIDE_PROJECT", "System document escapes the immutable documentation root");
    }
    const content = await this.#readBounded(filePath);
    const parsed = parseMarkdownRecord(content, DocumentFrontmatterSchema, filePath);
    return {
      ...parsed,
      metadata: {
        ...parsed.metadata,
        id: `system:${topic.id}`,
        description: parsed.metadata.description || topic.route,
        version: parsed.metadata.version || manifest.version
      },
      type: "document",
      source: "system",
      readOnly: true,
      path: filePath,
      revision: revisionOf(content),
      legacy: false
    };
  }

  async #readBounded(filePath) {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > this.maxFileBytes) {
      throw new ProjectStoreError("FILE_TOO_LARGE", "System document exceeds the configured size limit", { size: info.size, limit: this.maxFileBytes });
    }
    return readFile(filePath, "utf8");
  }

  async #availableSourceRoots() {
    return (await this.listSources()).filter(source => source.available).map(source => ({ ...source, canonicalPath: source.canonicalPath }));
  }

  #validateSourceRoot(source) {
    if (!source || typeof source.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(source.id)
      || typeof source.path !== "string" || !path.isAbsolute(source.path)
      || (source.description !== undefined && typeof source.description !== "string")) {
      throw new ProjectStoreError("INVALID_SYSTEM_DOCS", "Installed agent documentation source root is invalid");
    }
  }

  #assertContained(root, candidate) {
    const relative = path.relative(root, candidate);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new ProjectStoreError("PATH_OUTSIDE_PROJECT", "Source path escapes its declared root");
    }
  }

  async #sourceRoot(rootId) {
    const source = (await this.listSources()).find(candidate => candidate.id === rootId);
    if (!source) throw new ProjectStoreError("SOURCE_ROOT_NOT_FOUND", `Unknown declared source root: ${rootId}`);
    if (!source.available) throw new ProjectStoreError("SOURCE_ROOT_UNAVAILABLE", `Declared source root is not installed: ${rootId}`);
    return source;
  }

  async #sourceFile(root, relativePath) {
    const candidate = String(relativePath || "");
    if (!candidate || path.isAbsolute(candidate) || candidate.split(/[\\/]/u).some(segment => !segment || segment === "." || segment === "..")) {
      throw new ProjectStoreError("INVALID_ARGUMENT", "Source path must be a relative path below its declared root");
    }
    let canonical;
    try { canonical = await realpath(path.join(root.canonicalPath, candidate)); } catch (error) {
      if (error.code === "ENOENT") throw new ProjectStoreError("NOT_FOUND", `Source path was not found: ${candidate}`);
      throw error;
    }
    this.#assertContained(root.canonicalPath, canonical);
    return canonical;
  }

  async #sourceDirectory(root, relativePath) {
    const candidate = await this.#sourceFile(root, relativePath);
    if (!(await stat(candidate)).isDirectory()) throw new ProjectStoreError("INVALID_ARGUMENT", "Source search path must be a directory");
    return candidate;
  }
}
