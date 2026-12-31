import { taskOutcome } from "@appmage/app-sdk/tasks";

const folderOf = at => at.slice(0, at.lastIndexOf("/")) || "/";
const nameOf = at => at.slice(at.lastIndexOf("/") + 1);
const RESULTS_KEPT = 256; // a task keeps this many results, what failed first
const STEPS_KEPT = 50;

/**
 * What this window did and can take back: a rename, a move, a move to the Trash. The newest is taken back first, with the
 * same operations that did it, and these never replace anything. A step that replaced something cannot be taken back, and
 * nothing before it can: the list starts again. It is a person's action; the Assistant renames, moves and restores by path.
 */
export class FilesUndo {
  constructor({ model, onChange = () => {} }) {
    Object.assign(this, { model, onChange });
    this.steps = []; // { kind: "rename" | "move" | "trash", items: [{ now, was }], pending }
    this.group = null;
    this.busy = false;
  }

  get last() { return this.steps.at(-1) || null; }

  forget() { this.steps = []; if (this.group) this.group.step = null; this.onChange(); }

  record(kind, items, pending = 0) {
    let step = this.group?.step;
    if (!step) {
      this.steps.push(step = { kind, items: [], pending: 0 });
      if (this.steps.length > STEPS_KEPT) this.steps.shift();
      if (this.group) this.group.step = step;
    }
    step.items.push(...items); step.pending += pending;
    this.settle(step);
    return step;
  }

  settle(step) {
    if (!step.items.length && !step.pending) this.steps = this.steps.filter(other => other !== step);
    this.onChange();
  }

  /** A background task: its items count once it has ended, without those it did not move. */
  async follow(kind, items, ended) {
    const step = this.record(kind, [], 1);
    const task = await ended.catch(() => null);
    step.pending -= 1;
    const results = task?.metadata?.results || [], failed = new Set(results.filter(item => !String(item.state).startsWith("moved")).map(item => nameOf(item.source || "")));
    if (results.length && failed.size < RESULTS_KEPT && taskOutcome(task).done) step.items.push(...items.filter(item => !failed.has(nameOf(item.was))));
    this.settle(step);
  }

  /** Several commands that are one step for the person (a large selection goes to the Trash in groups). */
  async together(run) {
    this.group = { step: null };
    try { return await run(); } finally { this.group = null; }
  }

  /** Takes the newest step back. What could not be taken back stays the newest step. `move` starts the move of one folder's items. */
  async undo({ move }) {
    const step = this.last;
    if (!step || this.busy || step.pending) return false;
    this.busy = true;
    this.steps.pop();
    let left = [...step.items];
    try {
      if (step.kind === "rename") await this.model.renameEntry({ path: left[0].now, newName: nameOf(left[0].was), undoing: true });
      else if (step.kind === "trash") await this.model.restore({ paths: left.map(item => item.now), originals: left.map(item => item.was) });
      else for (const folder of new Set(step.items.map(item => folderOf(item.was)))) {
        await move({ paths: step.items.filter(item => folderOf(item.was) === folder).map(item => item.now), targetDirectory: folder, move: true, undoing: true });
        left = left.filter(item => folderOf(item.was) !== folder);
      }
      return true;
    } catch (error) {
      // An item that is gone, whose old folder is not found, or that the Trash has no note for, can never go back: it does
      // not block the steps before it. A folder that could not be read says nothing about its items.
      const folders = new Map(await Promise.all([...new Set(left.map(item => folderOf(item.was)))].map(async folder => [folder, await this.model.list(folder).then(() => true, problem => problem?.code !== "ENOENT")])));
      const there = await Promise.all(left.map(item => folders.get(folderOf(item.was)) && item.now !== error?.withoutNote && this.model.find(item.now).catch(() => true)));
      left = left.filter((_item, index) => there[index]);
      if (left.length) this.steps.push({ ...step, items: left });
      throw error;
    } finally { this.busy = false; this.onChange(); }
  }
}
