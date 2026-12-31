import { OmniSearchProvider } from "../OmniSearchProvider.js";

const KIND_WORDS = ["task", "tasks", "todo", "to-do", "document", "doc", "docs", "note", "notes", "project", "projects", "milestone", "milestones"];
const MAX_PROJECTS = 25;
const ICONS = { project: "bi bi-kanban", task: "bi bi-check2-square", document: "bi bi-file-earmark-text", milestone: "bi bi-flag" };
const BADGES = { project: "Project", task: "Task", document: "Doc", milestone: "Milestone" };

/**
 * The person's projects, and the tasks, documents and milestones in each, by name, for
 * the launcher and the Assistant's "find". Each result names its project; the active project's
 * things rank a little higher.
 */
export class ProjectsSearchProvider extends OmniSearchProvider {
  static id = "projects";
  static holds = { none: "names of projects, tasks and documents, as ProjectRpc lists them" };
  static label = "Projects";
  static icon = "bi bi-kanban";
  static priority = 36;
  static opensOnly = true;
  static defaultEnabled = true;
  static ownThings = true;
  static actions = {
    task: ["rpc:ProjectsRpc.taskMove", "rpc:ProjectsRpc.taskUpdate", "rpc:ProjectsRpc.taskCommentAdd", "rpc:ProjectsRpc.taskArchive", "rpc:ProjectsRpc.taskRead"],
    document: ["rpc:ProjectsRpc.documentRead", "rpc:ProjectsRpc.documentUpdate"],
    milestone: ["rpc:ProjectsRpc.milestoneUpdate", "rpc:ProjectsRpc.taskList"],
    project: ["rpc:ProjectsRpc.taskList", "rpc:ProjectsRpc.taskCreate", "rpc:ProjectsRpc.documentList", "rpc:ProjectsRpc.folderAssociate"],
  };

  /** The Projects store (tasks, documents) is shown here, not as files; a project's linked folders stay indexed. */
  async ownedPaths() {
    const projects = await this.appServer.getService("ProjectWorkspaceService").catch(() => null);
    return projects?.store?.dataRoot ? [projects.store.dataRoot] : [];
  }

  async search(query, context = {}) {
    const words = OmniSearchProvider.nameWords(query, KIND_WORDS, { mention: context.mention });
    if (!words.length || words.join("").length < 2) return [];
    const projects = await this.appServer.getService("ProjectWorkspaceService");
    if (!projects) return [];
    const score = (text) => OmniSearchProvider.nameScore(words, text, { mention: context.mention });
    const results = [];
    const { things, incomplete } = await this.names(projects);
    if (incomplete) context.incomplete?.();
    for (const thing of things) {
      const s = thing.kind === "project" ? Math.max(score(thing.title), score(thing.id.replace(/-/gu, " "))) : score(thing.title);
      if (!s) continue;
      results.push(this.createResult({
        id: `${thing.kind}:${thing.ref.project || ""}:${thing.id}`, title: thing.title, subtitle: thing.subtitle,
        icon: ICONS[thing.kind], badge: BADGES[thing.kind], score: s + thing.bonus,
        ref: thing.ref, payload: thing.payload,
      }));
    }
    return results;
  }

  /**
   * Every project, task, document and milestone as { kind, id, title, ref, payload }, kept in memory
   * and rebuilt only after Projects reports a change (its folder watchers see direct edits too). One damaged project doesn't
   * hide the others: the list is then `incomplete`, and not kept.
   */
  async names(projects) {
    return this.cached(projects.changeCount || 0, async () => {
      const { activeProject, projects: list = [] } = await projects.listWorkspaces();
      const things = [];
      let incomplete = false;
      const missing = () => { incomplete = true; return []; };
      await Promise.all(list.slice(0, MAX_PROJECTS).map(async (project) => {
        const name = project.title || project.id;
        const here = { project: project.id, ...(project.title && project.title !== project.id ? { projectTitle: project.title } : {}) };
        const bonus = project.id === activeProject ? 20 : 0;
        things.push({ kind: "project", id: project.id, title: name, bonus, subtitle: project.id === activeProject ? "Project • active" : "Project",
          ref: { kind: "project", app: "Projects", id: project.id }, payload: { projectId: project.id } });
        const [tasks, documents, milestones] = await Promise.all([
          projects.store.listTasks(project.id).catch(missing),
          projects.listDocuments(project.id, { source: "user" }).catch(missing),
          projects.listMilestones(project.id).catch(missing),
        ]);
        for (const task of tasks) {
          if (!task.metadata?.title) continue;
          const status = task.metadata.status || "backlog";
          things.push({ kind: "task", id: task.metadata.id, title: task.metadata.title, bonus, subtitle: `Task • ${status} • ${name}`,
            ref: { kind: "task", app: "Projects", id: task.metadata.id, ...here, status }, payload: { projectId: project.id, taskId: task.metadata.id, filePath: task.path } });
        }
        for (const doc of documents) {
          const id = doc.metadata?.id || doc.id;
          things.push({ kind: "document", id, title: doc.metadata?.title || id, bonus: bonus - 10, subtitle: `Project document • ${name}`,
            ref: { kind: "document", app: "Projects", id, ...here }, payload: { projectId: project.id, documentId: id, filePath: doc.path } });
        }
        for (const milestone of milestones) {
          if (!milestone.metadata?.title) continue;
          things.push({ kind: "milestone", id: milestone.metadata.id, title: milestone.metadata.title, bonus: bonus - 10,
            subtitle: `Milestone • ${milestone.metadata.status || "planned"} • ${name}`,
            ref: { kind: "milestone", app: "Projects", id: milestone.metadata.id, ...here }, payload: { projectId: project.id, filePath: milestone.path } });
        }
      }));
      return { things, incomplete };
    }, (value) => !value.incomplete);
  }

  /** There is no Projects window yet: a task, document or milestone opens as its Markdown file. */
  async execute(item) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");
    if (!item.payload?.filePath) throw new Error("This item has no file to open");
    return registry.openFile(item.payload.filePath);
  }
}
