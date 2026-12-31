import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { command, state } from "@appmage/app-sdk/component";
import { contractError } from "@appmage/app-sdk/component";
import { notePresentation, materializeNoteEdit, updateNoteTasks, checklistFromText } from "../../DesktopNoteModel.js";
import { escapeHtml } from "@appmage/app-sdk/component";

const targetProperties = { widgetId: { type: "string", maxLength: 256 }, workspace: { type: "string", maxLength: 64 } };
const NOTE_COLORS = {
  yellow: { bg: "#fff1a8", ink: "#2b2412", shadow: "rgba(90, 66, 10, .26)" },
  blue: { bg: "#bfe3ff", ink: "#102438", shadow: "rgba(20, 80, 130, .24)" },
  green: { bg: "#c8f3c9", ink: "#102a16", shadow: "rgba(24, 96, 40, .24)" },
  pink: { bg: "#ffc7df", ink: "#381424", shadow: "rgba(120, 30, 70, .24)" },
  neutral: { bg: "#f1f3f5", ink: "#202733", shadow: "rgba(35, 42, 55, .22)" }
};

// A real configured Notes renderer, not an automation facade over Canvas.
const NOTE_COLOR_LABELS = { yellow: "Yellow", blue: "Blue", green: "Green", pink: "Pink", neutral: "Neutral" };

export class DesktopNotesWidget extends DesktopComponentBase {
  createTask = command({
    id: "desktop.widget.note.task.create", risk: "local-write",
    description: "Create an explicitly identified checklist task; verifies exact UI task state.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId","taskId","value"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 }, taskId: { type: "string", maxLength: 128 }, value: { type: "string", maxLength: 4096 } } },
    verify: function (input) { return { passed: this.readWidgetNoteTask(input)?.text === input.value && this.readWidgetNoteTask(input)?.done === false, scope: "ui" }; }
  }, function (input) { return this.applyWidgetNoteTask(input, "create", input.value); });

  setTaskDone = command({
    id: "desktop.widget.note.task.done.set", risk: "local-write",
    description: "Set one exact checklist task's checked state; verifies UI state.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId","taskId","value"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 }, taskId: { type: "string", maxLength: 128 }, value: { type: "boolean" } } },
    verify: function (input) { return { passed: this.readWidgetNoteTask(input)?.done === input.value, scope: "ui" }; }
  }, function (input) { return this.applyWidgetNoteTask(input, "done", input.value); });

  setTaskText = command({
    id: "desktop.widget.note.task.text.set", risk: "local-write",
    description: "Set literal text for one exact checklist task; verifies UI state.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId","taskId","value"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 }, taskId: { type: "string", maxLength: 128 }, value: { type: "string", maxLength: 4096 } } },
    verify: function (input) { return { passed: this.readWidgetNoteTask(input)?.text === input.value, scope: "ui" }; }
  }, function (input) { return this.applyWidgetNoteTask(input, "text", input.value); });

  removeTask = command({
    id: "desktop.widget.note.task.remove", risk: "destructive",
    description: "Remove one exact checklist task; verifies absence in selected note UI state.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId","taskId"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 }, taskId: { type: "string", maxLength: 128 } } },
    verify: function (input) { return { passed: this.readWidgetNoteTask(input) === null, scope: "ui" }; }
  }, function (input) { return this.applyWidgetNoteTask(input, "remove"); });

  setColor = command({
    id: "desktop.widget.note.color.set", risk: "local-write",
    description: "Set exact selected note color; verifies UI state, not durable persistence.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId","value"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 }, value: { type: "string", enum: ["yellow", "blue", "green", "pink", "neutral"] } } },
    verify: function (input) { return { passed: this.readWidgetNote(input).color === input.value, scope: "ui" }; }
  }, function (input) { return this.applyWidgetNoteField(input, "color", input.value); });

  setMode = command({
    id: "desktop.widget.note.mode.set", risk: "local-write",
    description: "Set exact selected note plain/checklist mode; verifies UI state, not durable persistence.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId","value"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 }, value: { type: "string", enum: ["note", "todo"] } } },
    verify: function (input) { return { passed: this.readWidgetNote(input).mode === input.value, scope: "ui" }; }
  }, function (input) { return this.applyWidgetNoteField(input, "mode", input.value); });

  setTitle = command({
    id: "desktop.widget.note.title.set", risk: "local-write",
    description: "Set exact selected note title; verifies UI state, not durable persistence.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId","value"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 }, value: { type: "string", maxLength: 512 } } },
    verify: function (input) { return { passed: this.readWidgetNote(input).title === input.value, scope: "ui" }; }
  }, function (input) { return this.applyWidgetNoteField(input, "title", input.value); });

  setText = command({
    id: "desktop.widget.note.text.set", risk: "local-write",
    description: "Set exact selected note text; verifies UI state, not durable persistence.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId","value"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 }, value: { type: "string", maxLength: 65536 } } },
    verify: function (input) { return { passed: this.readWidgetNote(input).text === input.value, scope: "ui" }; }
  }, function (input) { return this.applyWidgetNoteField(input, "text", input.value); });

  noteState = state({
    id: "desktop.widget.note.state",
    description: "Explicitly requested selected note identity/title/text. Private content is not included in bulk widget discovery.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","noteId"],
      properties: { ...targetProperties, noteId: { type: "string", maxLength: 256 } } }
  }, function (input) { return this.readWidgetNote(input); });

  constructor(config = {}) {
    super(config);
    this.canvas = config.canvas;
    this.widget = config.widget;
    this.element = config.body || null;
    this._placementCleanups = [];
  }

  escape(value) { return escapeHtml(value); }

  render() {
    const body = this.element, widget = this.widget;
    if (!body) return null;
    const presentation = this.readNotePresentation(widget);
    const view = presentation.view;
    this._renderedNoteViews ||= new WeakMap();
    if (body.dataset.renderedNoteId === widget.id && this._renderedNoteViews.get(body) === presentation) return;
    this._renderedNoteViews.set(body, presentation);
    body.dataset.renderedNoteId = widget.id;
    const card = body.closest(".desktop-widget");
    const color = NOTE_COLORS[view.color] ? view.color : "yellow";
    card.dataset.noteColor = color;
    card.style.setProperty("--note-bg", NOTE_COLORS[color].bg);
    card.style.setProperty("--note-ink", NOTE_COLORS[color].ink);
    card.style.setProperty("--note-shadow", NOTE_COLORS[color].shadow);
    const colors = Object.keys(NOTE_COLORS);
    this.releaseCommandBindings(body);
    for (const cleanup of this._placementCleanups.splice(0)) cleanup();
    body.innerHTML = `
      <div class="sticky-note-sheet">
        <input class="sticky-note-title" aria-label="${this.t("Note title")}" value="${this.escape(view.title)}">
        ${view.mode === "todo" ? this.noteChecklistMarkup(view) : `<textarea class="sticky-note-textarea" aria-label="${this.t("Desktop note")}" spellcheck="true" placeholder="${this.t("Write a note")}">${this.escape(view.text)}</textarea>`}
        <div class="note-footer">
          <div class="note-colors">${colors.map(color => `<button type="button" class="${view.color === color ? "active" : ""}" data-note-color="${color}" title="${this.t(NOTE_COLOR_LABELS[color] || color)}"></button>`).join("")}</div>
          <div class="note-actions">
            <button type="button" class="${view.mode === "todo" ? "active" : ""}" data-note-mode title="${this.t("Checklist")}"><i class="bi bi-check2-square"></i></button>
            <button type="button" data-new-note title="${this.t("New note")}"><i class="bi bi-plus-lg"></i></button>
            <button type="button" data-close-note title="${this.t("Close note")}"><i class="bi bi-archive"></i></button>
          </div>
        </div>
      </div>
    `;
    const title = body.querySelector(".sticky-note-title");
    const text = body.querySelector("textarea");
    // A detached/replaced editor must never retarget the current note.
    const selectedSource = presentation.source;
    const assertEditor = element => {
      if (this._componentDisposed || !element.isConnected || !body.contains(element) ||
          this._renderedNoteViews.get(body) !== presentation ||
          this.readNotePresentation(widget).source !== selectedSource)
        throw contractError("STALE_TARGET", "Note editor was replaced");
    };
    const target = () => ({ widgetId: widget.id, workspace: widget.workspace || "0,0", noteId: selectedSource.id || widget.id });
    const bindEdit = (element, commandId, event, input) => {
      if (element) this.bindCommand(element, { commandId, event, input: context => {
        assertEditor(element);
        return input(context);
      } });
    };
    this.bindPlacement(body.querySelector("[data-new-note]"), assertEditor, () => {
      return this.canvas.createParallelNoteWidget({ ...widget, ...view });
    });
    this.bindPlacement(body.querySelector("[data-close-note]"), assertEditor, () => {
      return this.canvas.desktopWidgetRemoveCommand({ widgetId: widget.id, workspace: this.canvas.currentWorkspaceKey });
    });
    bindEdit(body.querySelector("[data-note-mode]"), "desktop.widget.note.mode.set", "click", () => ({
      ...target(), value: this.readWidgetNote(target()).mode === "todo" ? "note" : "todo"
    }));
    body.querySelectorAll("[data-note-color]").forEach(button => bindEdit(button, "desktop.widget.note.color.set", "click", () => ({ ...target(), value: button.dataset.noteColor })));
    bindEdit(title, "desktop.widget.note.title.set", "input", ({ element }) => ({ ...target(), value: element.value }));
    bindEdit(text, "desktop.widget.note.text.set", "input", ({ element }) => ({ ...target(), value: element.value }));
    this.bindNoteChecklist(body, widget, bindEdit);
    return body;
  }

  bindPlacement(element, assertEditor, callback) {
    if (!element) return;
    const listener = event => {
      event.preventDefault?.();
      try {
        assertEditor(element);
        Promise.resolve(callback()).catch(error => this.log.warn("Note placement command failed", { code: error.code || "COMMAND_FAILED" }));
      } catch (error) { this.log.warn("Note placement command refused", { code: error.code || "COMMAND_FAILED" }); }
    };
    element.addEventListener("click", listener);
    this._placementCleanups.push(() => element.removeEventListener("click", listener));
  }

  noteChecklistMarkup(widget) {
    const tasks = Array.isArray(widget.tasks) ? widget.tasks : [];
    return `
      <form class="note-task-form"><input name="task" placeholder="${this.t("Add a task")}" autocomplete="off"><button aria-label="Add" data-i18n-aria-label="Add" type="submit"><i class="bi bi-plus-lg"></i></button></form>
      <div class="note-task-list">
        ${tasks.length ? tasks.map(task => `<label class="note-task-row"><input type="checkbox" data-note-task="${this.escape(task.id)}" ${task.done ? "checked" : ""}><span data-i18n-skip>${this.escape(task.text)}</span><button aria-label="Remove" data-i18n-aria-label="Remove" type="button" data-remove-note-task="${this.escape(task.id)}"><i class="bi bi-x"></i></button></label>`).join("") : `<p class="widget-empty">${this.t("No tasks yet.")}</p>`}
      </div>
    `;
  }

  bindNoteChecklist(body, widget, bindEdit) {
    const form = body.querySelector(".note-task-form");
    if (!form) return;
    const selected = this.readNotePresentation(widget).source;
    const target = taskId => ({ widgetId: widget.id, workspace: widget.workspace || "0,0", noteId: selected.id || widget.id, taskId });
    bindEdit(form, "desktop.widget.note.task.create", "submit", () => ({ ...target(crypto.randomUUID()), value: String(form.elements.task.value || "").trim() }));
    body.querySelectorAll("[data-note-task]").forEach(input => bindEdit(input, "desktop.widget.note.task.done.set", "change", () => ({ ...target(input.dataset.noteTask), value: input.checked })));
    body.querySelectorAll("[data-remove-note-task]").forEach(button => bindEdit(button, "desktop.widget.note.task.remove", "click", () => target(button.dataset.removeNoteTask)));
  }

  readNotePresentation(widget = this.widget) {
    this._notePresentations ||= new WeakMap();
    const presentation = notePresentation(widget, this._notePresentations.get(widget));
    this._notePresentations.set(widget, presentation);
    return presentation;
  }

  materializeNoteEdit(widget = this.widget) {
    return materializeNoteEdit(widget, this.readNotePresentation(widget));
  }

  resolveWidgetNote({ widgetId, workspace, noteId }) {
    if (this._componentDisposed || this.canvas?._componentDisposed || this.element?.isConnected === false) throw contractError("STALE_TARGET", "Note component is no longer mounted");
    if (typeof noteId !== "string" || !noteId || noteId.length > 256) throw contractError("INVALID_COMMAND_INPUT", "Invalid selected note identity");
    const matches = this.canvas.layout.widgets.filter(item => item.id === widgetId);
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Duplicate widget identity");
    const widget = matches[0];
    if (widget !== this.widget || widget.type !== "notes" || (widget.workspace || "0,0") !== workspace || !this.canvas.isOnCurrentWorkspace(widget))
      throw contractError("STALE_TARGET", "Note widget is missing or its workspace changed");
    const presentation = this.readNotePresentation(widget);
    if ((presentation.source.id || widget.id) !== noteId) throw contractError("STALE_TARGET", "Selected note changed");
    if (Array.isArray(widget.notes) && widget.notes.filter(note => note?.id === noteId).length > 1)
      throw contractError("AMBIGUOUS_TARGET", "Duplicate selected note identity");
    return { widget, presentation };
  }

  readWidgetNote(target) {
    const { presentation } = this.resolveWidgetNote(target);
    const tasks = Array.isArray(presentation.view.tasks) ? presentation.view.tasks : [];
    return { noteId: target.noteId, title: String(presentation.view.title), text: String(presentation.view.text), mode: presentation.view.mode, color: presentation.view.color,
      tasks: tasks.slice(0, 128).map(task => ({ id: task?.id ?? null, text: typeof task?.text === "string" ? task.text : null, done: Boolean(task?.done) })), taskTotal: tasks.length, tasksTruncated: tasks.length > 128 };
  }

  readWidgetNoteTask(target) {
    const { presentation } = this.resolveWidgetNote(target);
    const matches = (presentation.view.tasks || []).filter(task => task?.id === target.taskId);
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Duplicate task identity");
    return matches.length ? { id: matches[0].id, text: matches[0].text, done: Boolean(matches[0].done) } : null;
  }

  applyWidgetNoteTask(target, operation, value) {
    const { widget, presentation } = this.resolveWidgetNote(target);
    const tasks = updateNoteTasks(presentation, operation, { taskId: target.taskId, value });
    const note = materializeNoteEdit(widget, presentation);
    note.tasks = tasks;
    if (operation !== "done") note.text = tasks.map(task => task.text).join("\n");
    this.canvas.saveLayout();
    this.applicationContract?.notify("desktop.widget.note.state");
    const card = this.element?.closest?.(".desktop-widget");
    const cards = card ? [card] : [];
    for (const card of cards) {
      const body = card.querySelector(".widget-body");
      if (body) { body.dataset.renderedNoteId = ""; this.render(); }
    }
    return { taskId: target.taskId, verificationScope: "ui" };
  }

  applyWidgetNoteField(target, field, value) {
    if (!["title", "text", "mode", "color"].includes(field) || typeof value !== "string" || value.includes("\0") || value.length > (field === "title" ? 512 : 65536) || (field === "mode" && !["note", "todo"].includes(value)) || (field === "color" && !Object.hasOwn(NOTE_COLORS, value)))
      throw contractError("INVALID_COMMAND_INPUT", "Invalid note field/value");
    const { widget, presentation } = this.resolveWidgetNote(target);
    const convertedTasks = field === "mode" && value === "todo" ? checklistFromText(presentation.view.text, presentation.view.tasks) : null;
    const note = materializeNoteEdit(widget, presentation);
    note[field] = value;
    if (convertedTasks) note.tasks = convertedTasks;
    const card = this.element?.closest?.(".desktop-widget");
    const cards = card ? [card] : [];
    for (const card of cards) {
      if (field === "color") {
        card.dataset.noteColor = value;
        const palette = NOTE_COLORS[value];
        card.style.setProperty("--note-bg", palette.bg);
        card.style.setProperty("--note-ink", palette.ink);
        card.style.setProperty("--note-shadow", palette.shadow);
        card.querySelectorAll("[data-note-color]").forEach(button => button.classList.toggle("active", button.dataset.noteColor === value));
        continue;
      }
      if (field === "mode") {
        const body = card.querySelector(".widget-body");
        if (body) { body.dataset.renderedNoteId = ""; this.render(); }
        continue;
      }
      const input = card.querySelector(field === "title" ? ".sticky-note-title" : ".sticky-note-textarea");
      if (input && input.value !== value) input.value = value;
    }
    this.canvas.saveLayout();
    this.applicationContract?.notify("desktop.widget.note.state");
    return { noteId: target.noteId, verificationScope: "ui" };
  }

  destroy() {
    super.destroy();
    for (const cleanup of this._placementCleanups.splice(0)) cleanup();
    this.canvas = null;
    this.widget = null;
    this.element = null;
  }
}
