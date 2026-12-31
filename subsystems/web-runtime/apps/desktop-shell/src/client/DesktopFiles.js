// Selection, new folder, rename, copy, cut, paste and Trash for the files on the desktop.
//
// The clipboard is the system's (copiedFiles.js), so a file copied in Files or another program is pasted here and the
// other way round. The transfer runs as a task and shows its own progress. A name is typed in a field over the icon, not in it:
// inside the button, Space would press it.
import { copiedFiles, copyFiles } from "@appmage/app-sdk/component";
import { snapDesktopPoint } from "./DesktopCanvasModel.js";

const nameOf = (filePath) => String(filePath).replace(/\/+$/u, "").split("/").pop();
const parentOf = (filePath) => String(filePath).replace(/\/+$/u, "").split("/").slice(0, -1).join("/");
const validName = (name) => name !== "." && name !== ".." && !/[/\u0000-\u001f\u007f]/u.test(name) && new TextEncoder().encode(name).length <= 255;

/** NAME, or "NAME 2", "NAME 3"… when it is taken. */
export function freeName(name, taken) {
  if (!taken.has(name)) return name;
  let number = 2;
  while (taken.has(`${name} ${number}`)) number += 1;
  return `${name} ${number}`;
}

const CLICK_PX = 4;
const icons = (host) => [...(host?.querySelectorAll(".desktop-icon[data-path]") || [])];
const meets = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Whether NAME is what a copy of SOURCE in its own folder is called ("a (Copy).txt", "a (Copy 2).txt"). */
export function isCopyName(name, source) {
  const dot = source.lastIndexOf(".");
  return [[source, ""], ...(dot > 0 ? [[source.slice(0, dot), source.slice(dot)]] : [])].some(([stem, ext]) =>
    name.startsWith(`${stem} (Copy`) && name.endsWith(`)${ext}`) && /^(?: \d+)?$/u.test(name.slice(stem.length + 6, name.length - ext.length - 1)));
}

export class DesktopFiles {
  /** CANVAS: the desktop canvas (rpc, t, log, layout, dialogs, rerender). */
  constructor(canvas) { this.canvas = canvas; this.editing = null; this.pasting = false; this.selected = new Set(); this.anchor = null; this.expected = []; }

  /** What an action on PATH's icon is about: all selected files when it is one of them, else only that one. */
  targets(filePath) {
    if (!filePath) return [];
    return this.selected.has(filePath) ? [...this.selected] : [filePath];
  }

  select(paths, anchor = null) {
    this.selected = new Set(paths);
    this.anchor = anchor;
    this.mark();
  }

  mark(host = this.canvas.element) {
    for (const icon of icons(host)) {
      const on = this.selected.has(icon.dataset.path);
      icon.classList.toggle("is-selected", on);
      icon.setAttribute("aria-pressed", String(on));
    }
  }

  /** A click on an icon: only it; with Ctrl it is added or taken out; with Shift everything from the last one to it. */
  pick(filePath, { ctrlKey = false, shiftKey = false } = {}) {
    if (shiftKey && this.anchor) {
      const order = icons(this.canvas.element).map((icon) => icon.dataset.path);
      const [from, to] = [order.indexOf(this.anchor), order.indexOf(filePath)].sort((a, b) => a - b);
      if (from >= 0) { this.select([...(ctrlKey ? this.selected : []), ...order.slice(from, to + 1)], this.anchor); return; }
    }
    const next = new Set(ctrlKey ? this.selected : []);
    if (!next.delete(filePath)) next.add(filePath);
    this.select(next, filePath);
  }

  /** Clicks on a file's icon. A press that moves the icon is not a click. */
  bindIcon(button, file) {
    let down = null;
    button.addEventListener("pointerdown", (event) => { down = event.button === 0 ? { x: event.clientX, y: event.clientY } : null; });
    button.addEventListener("click", (event) => {
      const still = down && Math.abs(event.clientX - down.x) < CLICK_PX && Math.abs(event.clientY - down.y) < CLICK_PX;
      down = null;
      if (!still) return;
      this.pick(file.path, event);
      button.focus?.();
    });
    // Before the menu is asked for: it is about what is selected then.
    button.addEventListener("contextmenu", () => { if (!this.selected.has(file.path)) this.select([file.path], file.path); }, { capture: true });
  }

  /** The empty desktop: a click selects nothing, a drag selects the icons it touches (with Ctrl or Shift, also those). */
  bindDesktop(element) {
    element.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.target !== element) return;
      const kept = event.ctrlKey || event.shiftKey ? [...this.selected] : [];
      this.select(kept);
      const start = { x: event.clientX, y: event.clientY }, origin = element.getBoundingClientRect();
      let frame = null;
      const move = (at) => {
        if (!frame && Math.hypot(at.clientX - start.x, at.clientY - start.y) < CLICK_PX) return;
        if (!frame) { frame = document.createElement("div"); frame.className = "desktop-selection-frame"; element.appendChild(frame); }
        const area = { left: Math.min(start.x, at.clientX), right: Math.max(start.x, at.clientX), top: Math.min(start.y, at.clientY), bottom: Math.max(start.y, at.clientY) };
        Object.assign(frame.style, { left: `${area.left - origin.left}px`, top: `${area.top - origin.top}px`, width: `${area.right - area.left}px`, height: `${area.bottom - area.top}px` });
        this.select([...kept, ...icons(element).filter((icon) => meets(icon.getBoundingClientRect(), area)).map((icon) => icon.dataset.path)]);
      };
      const stop = () => {
        for (const [type, run] of [["pointermove", move], ["pointerup", stop], ["pointercancel", stop]]) element.removeEventListener(type, run);
        frame?.remove();
        // The keys (Delete, Ctrl+C) work on the icon that has the focus.
        if (frame) icons(element).find((icon) => this.selected.has(icon.dataset.path))?.focus?.();
      };
      element.setPointerCapture?.(event.pointerId);
      for (const [type, run] of [["pointermove", move], ["pointerup", stop], ["pointercancel", stop]]) element.addEventListener(type, run);
    });
  }

  /** The other selected icons go where the dragged one goes. DONE: keep the places. */
  dragAlong(filePath, dx, dy, done = false) {
    if (!this.selected.has(filePath) || this.selected.size < 2) return;
    for (const icon of icons(this.canvas.element)) {
      const other = icon.dataset.path;
      if (other === filePath || !this.selected.has(other)) continue;
      const from = this.canvas.layout.positions[other] || (icon._dragFrom ||= { x: Number.parseFloat(icon.style.left) || 8, y: Number.parseFloat(icon.style.top) || 8 });
      const to = done ? snapDesktopPoint(from.x + dx, from.y + dy) : { x: Math.max(8, from.x + dx), y: Math.max(8, from.y + dy) };
      if (done) { this.canvas.layout.positions[other] = to; delete icon._dragFrom; }
      icon.style.left = `${to.x}px`;
      icon.style.top = `${to.y}px`;
    }
  }

  /** FILES as the folder has them now: a copy made here is given the workspace it was pasted on; its name is known only now. */
  adopt(files) {
    if (!this.expected.length) return;
    const { fileWorkspaces } = this.canvas.layout;
    let found = false;
    this.expected = this.expected.filter((copy) => {
      const file = files.find((item) => !copy.before.has(item.name) && !fileWorkspaces[item.path] && isCopyName(item.name, copy.source));
      if (!file) return true;
      fileWorkspaces[file.path] = copy.workspace;
      return !(found = true);
    });
    if (found) this.canvas.saveLayout();
  }

  /** After every redraw: what is no longer shown is no longer selected, so no key acts on a file out of sight. */
  drawn(host) {
    const shown = new Set(icons(host).map((icon) => icon.dataset.path));
    this.selected = new Set([...this.selected].filter((item) => shown.has(item)));
    this.mark(host);
    this.showEditor(host);
  }

  t(key, values) { return this.canvas.t(key, values); }

  async copy(filePath, cut = false) {
    if (!filePath) return;
    try { await copyFiles((method, params) => this.canvas.rpc(method, params), this.targets(filePath), cut); }
    catch (error) { await this.tell(this.t(cut ? "Nothing was cut" : "Nothing was copied"), this.t("The clipboard did not take the files. Try again."), error); }
  }

  async names() {
    const listing = await this.canvas.rpc("FileManagerRpc.listDirectory", { directoryPath: await this.folder(), showHidden: true });
    if (!Array.isArray(listing?.files)) throw new Error("The desktop folder could not be read");
    return new Set(listing.files.map((item) => item.name));
  }

  /** The reason goes to the log; the person reads TITLE and TEXT. */
  async tell(title, text, error) {
    this.canvas.log.warn("A desktop file action failed", { title, code: error?.code || null, error: error?.message });
    try { await this.canvas.alertDialog(text, { title, severity: "error", icon: "error" }); }
    catch (failure) { this.canvas.log.warn("The failure could not be shown", { error: failure?.message }); }
  }

  /** A new folder on the workspace in front, where the menu was opened, with its name ready to be typed over. */
  async newFolder({ x, y } = {}) {
    const { canvas } = this;
    try {
      const made = await canvas.rpc("FileManagerRpc.createDirectory", { parentPath: await this.folder(), name: freeName(this.t("New Folder"), await this.names()) });
      if (!made?.path) throw new Error("No path for the new folder");
      canvas.layout.fileWorkspaces[made.path] = canvas.currentWorkspaceKey;
      if (Number.isFinite(x) && Number.isFinite(y)) canvas.layout.positions[made.path] = snapDesktopPoint(x, y);
      canvas.saveLayout();
      this.editing = { path: made.path, value: nameOf(made.path), isDir: true };
      await canvas.rerender();
    } catch (error) { await this.tell(this.t("Couldn't create the folder"), this.t("Nothing was changed. Try again in a moment."), error); }
  }

  async paste() {
    const workspace = this.canvas.currentWorkspaceKey; // where the person is now, not when the clipboard has answered
    let clip;
    try { clip = await copiedFiles((method, params) => this.canvas.rpc(method, params)); }
    catch (error) { await this.tell(this.t("Paste failed"), this.t("Nothing was changed. Try again in a moment."), error); return; }
    // Cut files leave the clipboard once they are really moved (ClipboardService.cutPasted).
    if (clip) await this.bring(clip.paths, clip.move, workspace);
  }

  /** Copies or moves PATHS to the desktop, onto WORKSPACE (the one in front now). True when it was started. */
  async bring(paths, move = false, workspace = this.canvas.currentWorkspaceKey) {
    const { canvas } = this;
    if (this.pasting) return false;
    this.pasting = true;
    try {
      const desktop = await this.folder();
      const outside = paths.filter((item) => parentOf(item) !== desktop);
      // Cut and pasted where it is: nothing to do. Copied where it is: a second one, "(Copy)".
      const inside = move ? [] : paths.filter((item) => parentOf(item) === desktop);
      const taken = outside.length || inside.length ? await this.names() : new Set();
      const replaced = outside.filter((item) => taken.has(nameOf(item)));
      if (replaced.length && !await canvas.confirmDialog(this.question(replaced.map(nameOf)), { title: this.t("File Conflict"), labels: { primary: this.t("Replace"), secondary: this.t("Cancel") } })) return false;
      for (const item of outside) canvas.layout.fileWorkspaces[`${desktop}/${nameOf(item)}`] = workspace;
      if (outside.length) canvas.saveLayout();
      const copies = inside.map((item) => ({ source: nameOf(item), before: taken, workspace }));
      this.expected.push(...copies);
      // Only what the question named is replaced; a name that appears meanwhile is refused.
      try {
        for (const [onConflict, sourcePaths] of [["refuse", [...inside, ...outside.filter((item) => !replaced.includes(item))]], ["replace", replaced]]) {
          if (sourcePaths.length) await canvas.rpc("FileManagerRpc.copyOrMove", { sourcePaths, targetDirectory: desktop, isMove: move, onConflict });
        }
      } catch (error) { this.expected = this.expected.filter((copy) => !copies.includes(copy)); throw error; }
      return true;
    } catch (error) {
      await this.tell(this.t("Paste failed"), this.t("The files may have been moved or deleted. Copy them again."), error);
      return false;
    } finally { this.pasting = false; }
  }

  /** The desktop folder's full path. The person can have given it another name or place (user-dirs.dirs). */
  async folder() {
    const folder = (await this.canvas.rpc("FileManagerRpc.getUserDirectories", {}))?.desktop;
    if (!folder) throw new Error("The desktop folder is not known");
    return folder;
  }

  question(names) {
    if (names.length === 1) return this.t("\"{name}\" already exists in this folder. Do you want to replace it?", { name: names[0] });
    const shown = names.slice(0, 5).map((name) => `"${name}"`).join(", ");
    return this.t("{count} items already exist in this folder: {names}. Do you want to replace them?", { count: names.length,
      names: names.length > 5 ? this.t("{names} and {count} more", { names: shown, count: names.length - 5 }) : shown });
  }

  async trash(filePath) {
    const paths = this.targets(filePath);
    if (!paths.length) return;
    let left = [], failure = null;
    try {
      const result = await this.canvas.rpc("FileManagerRpc.trashPaths", { paths });
      const failed = (result?.results || []).filter((item) => item?.trashed === false);
      if (result?.success === false) { left = failed.length ? failed.map((item) => item.path || filePath) : paths; failure = Object.assign(new Error("Not moved to the Trash"), { code: failed[0]?.code }); }
    } catch (error) { left = paths; failure = error; }
    if (left.length === 1) await this.tell(this.t("Move to Trash failed"), this.t("\"{name}\" was not moved. It may be in use, or already gone.", { name: nameOf(left[0]) }), failure);
    else if (left.length) await this.tell(this.t("Move to Trash failed"), this.t("{count} items were not moved. They may be in use, or already gone.", { count: left.length }), failure);
    await this.canvas.rerender();
  }

  startRename(filePath, isDir = false) {
    if (!filePath) return;
    this.editing = { path: filePath, value: nameOf(filePath), isDir };
    this.showEditor();
  }

  /** The name field over the icon. The canvas calls it after every redraw: what was typed so far stays. */
  showEditor(host = this.canvas.element?.querySelector(".desktop-icons")) {
    const { editing } = this;
    if (!editing || !host) return;
    const icon = [...host.querySelectorAll(".desktop-icon[data-path]")].find((item) => item.dataset.path === editing.path);
    if (!icon) return;
    host.querySelectorAll(".desktop-icon-name").forEach((old) => old.remove());
    const input = document.createElement("input");
    input.type = "text";
    input.className = "desktop-icon-name";
    input.value = editing.value;
    input.setAttribute("aria-label", this.t("Name"));
    input.style.left = icon.style.left;
    input.style.top = `calc(${icon.style.top} + 52px)`;
    const done = (save) => {
      if (this.editing !== editing) return;
      this.editing = null;
      input.remove();
      void (save ? this.rename(editing, input.value.trim()) : null);
      icon.focus?.();
    };
    input.addEventListener("input", () => { editing.value = input.value; });
    for (const type of ["pointerdown", "dblclick", "contextmenu"]) input.addEventListener(type, (event) => event.stopPropagation());
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); done(event.key === "Enter"); }
    });
    // A redraw takes the field away without the person leaving it, so look again once it is over.
    input.addEventListener("blur", () => setTimeout(() => { if (input.isConnected && document.activeElement !== input) done(true); }));
    host.appendChild(input);
    const focus = () => {
      if (!input.isConnected || this.editing !== editing) return;
      const dot = editing.isDir ? -1 : input.value.lastIndexOf(".");
      input.focus();
      input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
    };
    if (input.isConnected) focus(); else requestAnimationFrame(focus);
  }

  async rename({ path: from, isDir }, name) {
    const { canvas } = this, old = nameOf(from);
    if (!name || name === old) return;
    const refuse = async (text, error) => {
      await this.tell(this.t("Rename failed"), text, error);
      this.editing = { path: from, value: name, isDir };
      this.showEditor();
    };
    if (!validName(name)) { await refuse(this.t("A name can't contain / and can't be longer than 255 characters.")); return; }
    const to = `${parentOf(from)}/${name}`;
    try { await canvas.rpc("FileManagerRpc.renameOrMove", { sourcePath: from, targetPath: to, onConflict: "refuse" }); }
    catch (error) {
      if (error?.code === "TARGET_EXISTS" || /already exists/u.test(error?.message || "")) { await refuse(this.t("A file with that name already exists. Choose another name."), error); return; }
      await this.tell(this.t("Rename failed"), this.t("\"{name}\" was not renamed. It may have been moved or deleted.", { name: old }), error);
      await canvas.rerender();
      return;
    }
    // Its place, workspace and group go with it.
    for (const kept of [canvas.layout.positions, canvas.layout.fileWorkspaces]) {
      if (kept[from] !== undefined) { kept[to] = kept[from]; delete kept[from]; }
    }
    if (this.selected.delete(from)) this.selected.add(to);
    for (const group of canvas.layout.groups || []) group.items = (group.items || []).map((item) => (item === from ? to : item));
    canvas.saveLayout();
    await canvas.rerender();
  }

  /** Keys on a file's icon, as in Files. Copy, cut and Delete are about all selected files when this is one of them. */
  key(event, file) {
    const chord = event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey ? event.key.toLowerCase() : null;
    const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey ? event.key : null;
    const run = { c: () => void this.copy(file.path), x: () => void this.copy(file.path, true), v: () => void this.paste(),
      a: () => this.select(icons(this.canvas.element).map((icon) => icon.dataset.path), file.path), " ": () => this.pick(file.path, { ctrlKey: true }) }[chord]
      || { F2: () => this.startRename(file.path, file.isDir), Delete: () => void this.trash(file.path), ...(this.selected.size ? { Escape: () => this.select([]) } : {}) }[plain];
    if (!run) return false;
    event.preventDefault();
    event.stopPropagation();
    run();
    return true;
  }
}
