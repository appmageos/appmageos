// Timeline editing gestures -> commands (UI spec §4.10). Pure, so one table test proves every gesture is exactly
// one studio.timeline.edit (= StudioRpc.clipEdit = os-cfg studio clip-edit) or studio.edit.undo/redo, nothing else.
//
//   Ctrl+B                 split the selected clip at the playhead
//   Delete / Backspace     delete;  Shift+Delete: ripple-delete (close the gap)
//   Ctrl+D                 duplicate
//   Alt+← / Alt+→          trim the end one frame (Shift: the start)
//   Ctrl+← / Ctrl+→        move one frame (Shift: one second)
//   Ctrl+Z / Ctrl+Shift+Z  undo / redo this window's own change
//   drag a clip            move (snapping);  drag its left/right edge: trim that edge

const r3 = v => Math.round(v * 1000) / 1000;

/** The command for a key on the timeline, or null. ctx: {selection: [ids], time, fps}. */
export function keyGesture(e, { selection = [], time = 0, fps = 30 } = {}) {
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key?.length === 1 ? e.key.toLowerCase() : e.key;
  if (mod && !e.altKey && key === "z") return e.shiftKey ? { id: "redo", input: {} } : { id: "undo", input: {} };
  if (mod && !e.altKey && key === "y") return { id: "redo", input: {} };
  const clip = selection.at(-1);
  if (!clip || selection.length !== 1) return null;
  const frame = r3(1 / (fps || 30));
  if (mod && !e.altKey && !e.shiftKey && key === "b") return { id: "edit", input: { op: "split", clip, at: r3(time) } };
  if (mod && !e.altKey && !e.shiftKey && key === "d") return { id: "edit", input: { op: "duplicate", clip } };
  if (!mod && !e.altKey && (key === "Delete" || key === "Backspace")) return { id: "edit", input: { op: e.shiftKey ? "ripple-delete" : "delete", clip } };
  const dir = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
  if (!dir) return null;
  if (e.altKey && !mod) return { id: "edit", input: { op: "trim", clip, edge: e.shiftKey ? "in" : "out", by: dir * frame } };
  if (mod && !e.altKey) return { id: "edit", input: { op: "move", clip, by: e.shiftKey ? dir : dir * frame } };
  return null;
}

/**
 * What the timeline's buttons do now: {split, delete, duplicate} -> the edit, or null while there is nothing for it.
 * Split takes the selected clip, or with nothing selected the picture under the playhead.
 * ctx: {clips: Map id -> {id, lane, at, end}, selection: [ids], time, fps}
 */
export function buttonEdits({ clips, selection = [], time = 0, fps = 30 }) {
  const edge = 0.5 / (fps || 30);
  const under = c => Boolean(c) && time > c.at + edge && time < c.end - edge;
  const one = selection.length === 1 ? clips.get(selection[0]) : null;
  const cut = one ?? (selection.length ? null : [...clips.values()].filter(c => c.lane === "video" && under(c)).at(-1));
  return {
    split: under(cut) ? { op: "split", clip: cut.id, at: r3(time) } : null,
    delete: one ? { op: "delete", clip: one.id } : null,
    duplicate: one ? { op: "duplicate", clip: one.id } : null,
  };
}

/** Which part of a clip a press at `x` px (from its left, `width` px wide) grabs: its in edge, out edge, or the body. */
export function grabPart(x, width, handle = 6) {
  if (width >= 3 * handle && x <= handle) return "in";
  if (width >= 3 * handle && x >= width - handle) return "out";
  return "move";
}

/** The command for a finished drag of `part` of clip {id, at} by `dt` seconds, or null for a click (no motion). */
export function dragGesture({ part, clip, dt }) {
  if (!clip || Math.abs(dt) < 1e-6) return null;
  if (part === "move") return { id: "edit", input: { op: "move", clip: clip.id, to: r3(Math.max(0, clip.at + dt)), snap: true } };
  return { id: "edit", input: { op: "trim", clip: clip.id, edge: part, by: r3(dt), snap: true } };
}
