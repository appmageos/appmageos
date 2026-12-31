import { OmniSearchProvider } from "../OmniSearchProvider.js";
import { FilesystemSearchProvider, startsSomething } from "./FilesystemSearchProvider.js";

const KIND_WORDS = ["file", "files", "folder", "folders", "document", "documents"];
const SCORES = { exact: 500, prefix: 450, contains: 350 };

/**
 * Files and folders in the home folder by name, from the always-current file name
 * index (appmage-file-index), for the launcher and the Assistant's "find". Typed paths ("~/Doc",
 * "/etc") stay with FilesystemSearchProvider. Nothing when the index is off or not running.
 */
export class FileIndexSearchProvider extends OmniSearchProvider {
  static id = "file-index";
  static holds = { none: "names of files, as FileIndexRpc.search answers; private folders are not in the index" };
  static label = "Files & Folders";
  static icon = "bi bi-file-earmark";
  static priority = 39;
  static opensOnly = true;
  static defaultEnabled = true;
  static ownThings = true;
  static actions = {
    file: ["cmd:files read", "app:org.appmage.Files:files.entry.read", "rpc:FileManagerRpc.renameOrMove", "app:org.appmage.Files:files.entry.trash"],
    folder: ["cmd:files list", "app:org.appmage.Files:files.navigate", "cmd:files named"],
  };

  async index() {
    const index = await this.appServer.getService("FileIndexService");
    if (!index) throw new Error("The file index is not running");
    return index;
  }

  /** One question to the file index. Turned off in Settings, it has nothing; without an answer nobody knows what it has. */
  async ask(index, question, context) {
    const found = await index.search(question);
    if (found) {
      if (found.building) context.incomplete?.();
      return found;
    }
    if ((await index.settings?.())?.enabled === false) return { results: [] };
    throw new Error("The file index doesn't answer");
  }

  async search(query, context = {}) {
    const q = String(query || "").trim();
    if (context.mention) return this.mentioned(q, context);
    if (!q || /^[~/]|^\.\.?\//u.test(q)) return [];
    const said = q.toLowerCase().split(/\s+/u);
    const words = OmniSearchProvider.nameWords(q, KIND_WORDS);
    if (!words.length || words.join("").length < 2) return [];
    const kind = said.some((w) => w === "folder" || w === "folders") ? "folder" : null;
    const index = await this.index();
    const found = await this.ask(index, { q: words.join(" "), limit: this.config.limit ?? 12, kind }, context);
    if (!found.results?.length) return [];
    const home = await index.home();
    const linked = await this.linkedFolders();
    return found.results.map((r) => {
      const isDir = r.kind === "folder";
      const project = linked.find((f) => r.path === f.path || r.path.startsWith(`${f.path}/`));
      const shown = r.path.startsWith(`${home}/`) ? `~${r.path.slice(home.length)}` : r.path;
      return this.createResult({
        id: `path:${r.path}`,
        title: r.name,
        subtitle: shown,
        icon: isDir ? "bi bi-folder-fill" : "bi bi-file-earmark-text-fill",
        badge: isDir ? "FOLDER" : "FILE",
        score: (SCORES[r.match] ?? 350) - Math.min(100, (r.depth || 0) * 5),
        actions: [
          { id: "default", label: isDir ? "Open Folder in Files" : "Open File", icon: "bi bi-box-arrow-up-right" },
          ...(isDir ? [{ id: "terminal", label: "Open in Terminal", icon: "bi bi-terminal-fill" }] : []),
        ],
        ref: { kind: isDir ? "folder" : "file", app: "org.appmage.Files", id: r.path, ...(project ? project.ref : {}) },
        opens: isDir || !startsSomething(r.path),
        payload: { filePath: r.path, isDir },
      });
    });
  }

  /**
   * Folders linked to a project (Projects > folders), longest path first, so a file in one
   * says which project it belongs to (ref.project). Rebuilt only when Projects reports a change.
   */
  async linkedFolders() {
    const projects = await this.appServer.getService("ProjectWorkspaceService").catch(() => null);
    if (!projects?.listWorkspaces || !projects?.listAssociatedFolders) return [];
    return this.cached(projects.changeCount || 0, async () => {
      const { projects: list = [] } = await projects.listWorkspaces().catch(() => ({})); // partial: files are found without the project they belong to
      const out = [];
      await Promise.all(list.map(async (project) => {
        for (const folder of await projects.listAssociatedFolders(project.id).catch(() => [])) { // partial: as above
          if (!folder?.path) continue;
          out.push({ path: String(folder.path).replace(/\/+$/u, ""), ref: { project: project.id, ...(project.title && project.title !== project.id ? { projectTitle: project.title } : {}) } });
        }
      }));
      return out.sort((a, b) => b.path.length - a.path.length);
    });
  }

  /**
   * A message names a file only by its whole name with an extension ("send letter.docx to Ana");
   * plain words name too many files to be a mention. Those names are looked up exactly.
   */
  async mentioned(message, context) {
    const names = [...new Set(String(message || "").match(/[\w][\w.-]*\.[A-Za-z0-9]{1,6}\b/gu) || [])].filter((n) => n.length >= 5).slice(0, 3);
    const index = await this.index();
    const home = await index.home();
    const out = [];
    for (const name of names) {
      const found = await this.ask(index, { q: name, limit: 3, kind: "file" }, context);
      for (const r of found.results || []) {
        if (r.name.toLowerCase() !== name.toLowerCase()) continue;
        out.push(this.createResult({
          id: `path:${r.path}`, title: r.name, subtitle: r.path.startsWith(`${home}/`) ? `~${r.path.slice(home.length)}` : r.path,
          icon: "bi bi-file-earmark-text-fill", badge: "FILE", score: SCORES.exact,
          ref: { kind: "file", app: "org.appmage.Files", id: r.path }, payload: { filePath: r.path, isDir: false },
        }));
      }
    }
    return [...out, ...await this.mentionedFolders(message, index, home, context)];
  }

  /**
   * Run 27: "make todo.txt in AppMageTest" was written to ~/AppMageTest; the folder is
   * ~/Documents/AppMageTest. A folder is named by a capitalised or CamelCase word not starting the
   * sentence ("AppMageTest", "Archive"), or by the word before "folder". It counts only when at
   * most two folders have exactly that name, so a common word adds nothing.
   */
  async mentionedFolders(message, index, home, context) {
    const text = String(message || "");
    const words = text.split(/\s+/u).map((w) => w.replace(/^[^\w]+|[^\w-]+$/gu, ""));
    const named = new Set();
    words.forEach((w, i) => {
      if (w.length < 4) return;
      if (i > 0 && /^[A-Z][\w-]+$/u.test(w)) named.add(w);
      else if (/^[a-z]+[A-Z][\w-]*$/u.test(w)) named.add(w);
      if (/^folders?$/iu.test(words[i + 1] || "") && /^[\w-]{4,}$/u.test(w) && !/^(my|the|this|that|your)$/iu.test(w)) named.add(w);
    });
    const out = [];
    for (const name of [...named].slice(0, 3)) {
      const found = await this.ask(index, { q: name, limit: 4, kind: "folder" }, context);
      const exact = (found.results || []).filter((r) => r.name.toLowerCase() === name.toLowerCase());
      if (!exact.length || exact.length > 2) continue;
      for (const r of exact) {
        out.push(this.createResult({
          id: `path:${r.path}`, title: r.name, subtitle: r.path.startsWith(`${home}/`) ? `~${r.path.slice(home.length)}` : r.path,
          icon: "bi bi-folder-fill", badge: "FOLDER", score: SCORES.exact,
          ref: { kind: "folder", app: "org.appmage.Files", id: r.path }, payload: { filePath: r.path, isDir: true },
        }));
      }
    }
    return out;
  }

  execute(item, actionId = "default", context = {}) {
    return FilesystemSearchProvider.prototype.execute.call(this, item, actionId, context);
  }
}
