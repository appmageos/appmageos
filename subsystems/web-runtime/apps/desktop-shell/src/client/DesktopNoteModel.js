// Presentation is not persistence. Legacy collections retain every sibling note.
export function noteSource(widget) {
  const notes = Array.isArray(widget.notes) ? widget.notes.filter(note => note && typeof note === "object" && !Array.isArray(note)) : [];
  return notes.find(note => note.id === widget.activeNoteId) || notes[0] || widget;
}

export function notePresentation(widget, previous) {
  const source = noteSource(widget);
  const fields = { title: source.title ?? widget.title ?? "Sticky note", color: source.color ?? widget.color ?? "yellow",
    mode: source.mode ?? widget.mode ?? "note", text: source.text ?? widget.text ?? "",
    tasks: source.tasks };
  const signature = JSON.stringify(fields);
  if (previous?.signature === signature && previous.source === source) return previous;
  const view = structuredClone(fields);
  if (view.mode === "todo" && (!Array.isArray(view.tasks) || (!view.tasks.length && String(view.text).trim()))) view.tasks = checklistFromText(view.text);
  return { signature, source, view };
}

export function materializeNoteEdit(widget, presentation) {
  if (notePresentation(widget, presentation) !== presentation) throw Object.assign(new Error("Selected note or content changed"), { code: "STALE_TARGET" });
  const source = presentation.source;
  for (const field of ["title", "color", "mode", "text"]) source[field] = presentation.view[field];
  if (Array.isArray(presentation.view.tasks)) source.tasks = structuredClone(presentation.view.tasks);
  return source;
}

export function checklistFromText(text, previous = []) {
  const pools = new Map();
  for (const task of Array.isArray(previous) ? previous : []) {
    if (!task || typeof task.id !== "string" || typeof task.text !== "string") continue;
    const matches = pools.get(task.text) || [];
    matches.push(task); pools.set(task.text, matches);
  }
  return String(text ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const existing = pools.get(line)?.shift();
    return existing ? structuredClone(existing) : { id: crypto.randomUUID(), text: line, done: false };
  });
}

// Pure checklist edit: validate the complete input before changing persisted data.
export function updateNoteTasks(presentation, operation, { taskId, value }) {
  const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
  if (presentation.view.mode !== "todo") fail("CONTROL_NOT_ACTIONABLE", "Selected note is not a checklist");
  if (typeof taskId !== "string" || !taskId.length || taskId.length > 128 || /[\u0000-\u001f\u007f]/u.test(taskId)) fail("INVALID_COMMAND_INPUT", "Invalid task identity");
  if (!["create", "remove", "done", "text"].includes(operation)) fail("INVALID_COMMAND_INPUT", "Invalid checklist operation");
  const tasks = presentation.view.tasks;
  if (!Array.isArray(tasks) || tasks.length > 256 || tasks.some(task => !task || typeof task.id !== "string" || !task.id.length || typeof task.text !== "string") || new Set(tasks.map(task => task.id)).size !== tasks.length)
    fail("CONTROL_NOT_ACTIONABLE", "Checklist records require valid unique identities");
  const index = tasks.findIndex(task => task.id === taskId);
  if (operation === "create" && index !== -1) fail("TARGET_ALREADY_EXISTS", "Task identity already exists");
  if (operation !== "create" && index === -1) fail("TARGET_NOT_FOUND", "Exact task is missing");
  if (["create", "text"].includes(operation) && (typeof value !== "string" || !value.trim() || value.length > 4096 || value.includes("\0"))) fail("INVALID_COMMAND_INPUT", "Invalid task text");
  if (operation === "done" && typeof value !== "boolean") fail("INVALID_COMMAND_INPUT", "Task checked state must be boolean");
  if (operation === "create" && tasks.length === 256) fail("CONTROL_NOT_ACTIONABLE", "Checklist task limit reached");
  const next = structuredClone(tasks);
  if (operation === "create") next.push({ id: taskId, text: value, done: false });
  else if (operation === "remove") next.splice(index, 1);
  else next[index][operation === "done" ? "done" : "text"] = value;
  return next;
}
