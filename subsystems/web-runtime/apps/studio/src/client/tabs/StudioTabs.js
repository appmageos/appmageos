// Studio's tab model (UI spec §1, decided 2026-12-12): one tab per open project, a Home tab when no
// project is open, and which tab a command acts on. No DOM: OsStudioApp draws the strip from it, and the
// tests drive it directly.

// The modes that are built. Story and Review (UI spec §2) join the list when a person can work in them.
export const MODES = ["edit", "media", "export"];
export const DEFAULT_MODE = "edit";
const STATE_VERSION = 1;

function fail(code, message, details) {
  return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

export class StudioTabs {
  constructor({ newId = () => `tab-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}` } = {}) {
    this.newId = newId;
    this.tabs = [];   // { id, kind: "home"|"project", project, title, mode, pinned, previewOpen }
    this.activeId = null;
  }

  get active() { return this.tabs.find(tab => tab.id === this.activeId) ?? null; }
  get projects() { return this.tabs.filter(tab => tab.kind === "project"); }
  byId(id) { return this.tabs.find(tab => tab.id === id) ?? null; }
  findProject(project) { return this.tabs.find(tab => tab.kind === "project" && tab.project === project) ?? null; }

  /** A new Home tab after the active one, made active. */
  home() {
    const tab = { id: this.newId(), kind: "home", project: null, title: null, mode: null, pinned: false, previewOpen: false };
    this.insertAfterActive(tab);
    this.activeId = tab.id;
    return tab;
  }

  /**
   * Open a project: its tab when it is already open (focused, nothing created), else the active Home tab
   * becomes the project's tab, else a new tab after the active one. {tab, created, reused}.
   */
  openProject(project, title = null) {
    const open = this.findProject(project);
    if (open) { this.activeId = open.id; if (title) open.title = title; return { tab: open, created: false, reused: false }; }
    const active = this.active;
    if (active?.kind === "home") {
      Object.assign(active, { kind: "project", project, title: title ?? project, mode: DEFAULT_MODE });
      return { tab: active, created: false, reused: true };
    }
    const tab = { id: this.newId(), kind: "project", project, title: title ?? project, mode: DEFAULT_MODE, pinned: false, previewOpen: false };
    this.insertAfterActive(tab);
    this.activeId = tab.id;
    return { tab, created: true, reused: false };
  }

  insertAfterActive(tab) {
    const at = this.tabs.findIndex(item => item.id === this.activeId);
    if (at < 0) this.tabs.push(tab); else this.tabs.splice(at + 1, 0, tab);
  }

  /** Close a tab; the last one closed leaves a Home tab. {closed, active} (the id now active). */
  close(id) {
    const at = this.tabs.findIndex(tab => tab.id === id);
    if (at < 0) return { closed: null, active: this.activeId };
    const [closed] = this.tabs.splice(at, 1);
    if (!this.tabs.length) this.home();
    else if (this.activeId === id) this.activeId = this.tabs[Math.min(at, this.tabs.length - 1)].id;
    return { closed, active: this.activeId };
  }

  select(id) {
    if (!this.byId(id)) throw fail("TAB_NOT_FOUND", `No Studio tab ${id}`);
    this.activeId = id;
    return this.active;
  }

  setMode(id, mode) {
    const tab = this.byId(id);
    if (!tab || tab.kind !== "project") throw fail("NO_DOCUMENT", "Modes belong to a project tab");
    if (!MODES.includes(mode)) throw fail("INVALID_INPUT", `Unknown mode ${mode}`);
    tab.mode = mode;
    return tab;
  }

  /** The shell's order after a drag (ids in strip order); tabs it does not name keep their place at the end. */
  reorder(ids) {
    const rank = new Map(ids.map((id, i) => [String(id), i]));
    this.tabs.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  }

  pin(id, pinned) {
    const tab = this.byId(id);
    if (!tab) return false;
    tab.pinned = Boolean(pinned);
    this.tabs = [...this.tabs.filter(t => t.pinned), ...this.tabs.filter(t => !t.pinned)];
    return true;
  }

  /**
   * The tab a command acts on (UI spec §1): the one named by `tab` (a tab id or a project id), else the active
   * project tab. Naming nothing while Home is in front: AMBIGUOUS_TARGET when projects are open (listed), else
   * NO_DOCUMENT.
   */
  resolve(scope) {
    if (typeof scope === "string" && scope) {
      const tab = this.byId(scope) ?? this.findProject(scope);
      if (!tab || tab.kind !== "project") throw fail("TARGET_NOT_FOUND", `No open Studio project or tab "${scope}"`, { tabs: this.summary() });
      return tab;
    }
    const active = this.active;
    if (active?.kind === "project") return active;
    const projects = this.projects;
    if (projects.length) throw fail("AMBIGUOUS_TARGET", `Home is in front and ${projects.length} projects are open: name one with tab (a tab id or a project id)`, { tabs: this.summary() });
    throw fail("NO_DOCUMENT", "No Studio project is open: open one with studio.project.select");
  }

  summary() {
    return this.tabs.map(tab => ({ id: tab.id, kind: tab.kind, project: tab.project, title: tab.title, mode: tab.mode, pinned: Boolean(tab.pinned), active: tab.id === this.activeId }));
  }

  /** What the window remembers (session restore): kind, project, mode, pin, whether its preview was open. */
  serialize() {
    return {
      v: STATE_VERSION,
      active: Math.max(0, this.tabs.findIndex(tab => tab.id === this.activeId)),
      tabs: this.tabs.map(tab => ({ kind: tab.kind, ...(tab.project ? { project: tab.project, title: tab.title, mode: tab.mode } : {}), ...(tab.pinned ? { pinned: true } : {}), ...(tab.previewOpen ? { previewOpen: true } : {}) })),
    };
  }

  /**
   * Restore a remembered window. `known` (a Set of project ids, or null to skip the check) drops projects that no
   * longer exist; duplicates collapse; nothing left gives one Home tab. The active tab is kept when it survived.
   */
  static restore(raw, known = null, options = {}) {
    const model = new StudioTabs(options);
    let wanted = null;
    if (raw && raw.v === STATE_VERSION && Array.isArray(raw.tabs)) {
      raw.tabs.forEach((saved, index) => {
        let tab = null;
        if (saved?.kind === "project" && typeof saved.project === "string" && saved.project && (!known || known.has(saved.project)) && !model.findProject(saved.project)) {
          tab = { id: model.newId(), kind: "project", project: saved.project, title: typeof saved.title === "string" ? saved.title : saved.project,
            mode: MODES.includes(saved.mode) ? saved.mode : DEFAULT_MODE, pinned: saved.pinned === true, previewOpen: saved.previewOpen === true };
        } else if (saved?.kind === "home" && !model.tabs.some(t => t.kind === "home")) {
          tab = { id: model.newId(), kind: "home", project: null, title: null, mode: null, pinned: false, previewOpen: false };
        }
        if (!tab) return;
        model.tabs.push(tab);
        if (index === raw.active) wanted = tab.id;
      });
    }
    model.tabs = [...model.tabs.filter(t => t.pinned), ...model.tabs.filter(t => !t.pinned)];
    if (!model.tabs.length) return (model.home(), model);
    model.activeId = wanted ?? model.tabs[0].id;
    return model;
  }
}
