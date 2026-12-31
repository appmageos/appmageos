import { DesktopComponentBase } from "@appmage/app-sdk";

const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};

const panels = {
  network(view, parent, box) {
    view.select(parent, "Network", [["on", "On"], ["off", "Off"]], box.access.network ? "on" : "off", network => ({ network }));
  },
  "linux-display"(view, parent, box) {
    view.select(parent, "Display", [["off", "Off"], ["on", "On"]], box.display ? "on" : "off", display => ({ display }));
  },
  // Where Box apps' files are kept, and what is encrypted.
  "android-session"(view, parent, box) {
    // Older Boxes are told in "android-files" until their files have moved.
    if (box.androidFiles === "home" && !box.androidMove) parent.append(node("p", view.host.t("Files Android apps save in Download, Documents, Pictures, Music or Movies go to your home folders and are encrypted like the rest of your home. The apps and their own data are stored on this computer outside your home.")));
    view.field(parent, "Android image", box.variant);
    const check = box.session;
    if (check?.checkedAt) {
      const state = value => value == null ? view.host.t("Not checked") :
        value ? view.host.t("Ready") : view.host.t("Unavailable");
      view.field(parent, "Last check", new Date(check.checkedAt).toLocaleString());
      view.field(parent, "Startup", state(check.boot));
      view.field(parent, "Graphics", state(check.graphics));
      view.field(parent, "Apps", state(check.apps));
    }
    view.select(parent, "Idle", [["balanced", "Balanced (suspend when idle)"], ["always", "Always running"]], box.lifecycle,
      lifecycle => ({ lifecycle }), false);
  },
  // Sound defaults to on; the microphone stays off until the person allows it.
  "box-media"(view, parent, box) {
    view.select(parent, "Sound", [["on", "On"], ["off", "Off"]], box.sound === false ? "off" : "on", sound => ({ sound }), view.busy);
    view.select(parent, "Microphone", [["off", "Off"], ["on", "On"]], box.microphone ? "on" : "off", microphone => ({ microphone }),
      view.busy || box.sound === false);
    view.select(parent, "Camera", [["off", "Off"], ["on", "On"]], box.camera ? "on" : "off", camera => ({ camera }), view.busy);
  },
  // Android: the same settings. A running Android keeps the camera it started with.
  "android-media"(view, parent, box) {
    view.select(parent, "Sound", [["on", "On"], ["off", "Off"]], box.sound === false ? "off" : "on", sound => ({ sound }), view.busy);
    view.select(parent, "Microphone", [["off", "Off"], ["on", "On"]], box.microphone ? "on" : "off", microphone => ({ microphone }),
      view.busy || box.sound === false);
    view.select(parent, "Camera", [["off", "Off"], ["on", "On"]], box.camera ? "on" : "off", camera => ({ camera }), view.busy);
    parent.append(node("p", view.host.t("A camera change applies the next time this Box starts.")));
  },
  // Android Boxes from before 0.3 keep their files in Android's own storage.
  "android-files"(view, parent, box) {
    const t = view.host.t.bind(view.host);
    const note = node("p", box.androidMove
      ? t("Android's saved files move into your home folders the next time this Box starts.")
      : t("Files Android apps save to Download, Documents, Pictures, Music and Movies stay inside this Box. Move them into your home folders, where they are encrypted with your home."));
    parent.append(note);
    if (box.androidMove) return;
    const move = node("button", t("Move Android files into home"), "machines-btn machines-btn-secondary");
    move.type = "button";
    move.disabled = view.locked;
    move.onclick = async () => {
      const ok = await view.host.confirmDialog(t("Stop Android first. At its next start, files in Android's Download, Documents, Pictures, Music and Movies folders move into your home folders. Files with the same name are kept side by side, nothing is overwritten."),
        { title: t("Move Android files into home"), confirmLabel: t("Move") });
      if (ok) await view.host.runCommand("machines.box.configure", { name: box.id, androidFiles: "home" });
    };
    parent.append(move);
  },
  "wine-drives"(view, parent, box) {
    parent.append(node("p", view.host.t("Files your Windows programs save in Documents, Downloads, Pictures, Music or Videos go to your home folders and are encrypted like the rest of your home. The programs themselves are stored on this computer outside your home.")));
    view.field(parent, "Windows drives", ["C:", box.folders.length && "F:", box.project && "P:"].filter(Boolean).join(" · "));
  },
  "wine-prefix"(view, parent, app) {
    const { installationId, windowsVersion, runner, prefixBytes } = app;
    if (!installationId) return;
    if (runner) view.field(parent, "Wine version", runner);
    if (prefixBytes) view.field(parent, "Size at last setup", new Intl.NumberFormat(undefined, {
      maximumFractionDigits: 1
    }).format(prefixBytes / 1048576) + " MiB");
    const options = [["win11", "Windows 11"], ["win10", "Windows 10"], ["win7", "Windows 7"]];
    if (!options.some(([id]) => id === windowsVersion)) options.unshift(["", windowsVersion || view.host.t("Unknown")]);
    const select = view.select(parent, "Windows version", [], windowsVersion,
      value => ({ installationId, windowsVersion: value }), view.busy);
    for (const [id, name] of options) {
      const option = new Option(name, id, false, id === windowsVersion || !id);
      option.disabled = !id;
      select.add(option);
    }
  },
  "managed-project"(view, parent, box) {
    const select = view.select(parent, "Read-only project for all apps", [["", "None"]], "", project => project ? { project } : { clearProject: true });
    select.disabled = true;
    view.host.rpc("ProjectsRpc.workspaceList", {}).then(result => {
      if (!select.isConnected) return;
      for (const item of result?.data?.projects || []) {
        if (item.kind === "managed") select.add(new Option(item.title + " (" + item.id + ")", item.id));
      }
      if (box.project && ![...select.options].some(o => o.value === box.project)) select.add(new Option(box.project, box.project));
      select.value = box.project || "";
      select.disabled = view.locked;
    }).catch(error => view.log.warn("Unable to load managed projects", error));
  }
};

export class MachinesBoxDetails extends DesktopComponentBase {
  constructor(config) {
    super(config);
    this.host = config.app;
    this.component = config.component;
  }

  field(parent, label, value) {
    const row = node("div", null, "machines-box-field");
    const content = node("span", value);
    content.dataset.i18nSkip = "";
    row.append(node("strong", this.host.t(label)), content);
    parent.append(row);
  }

  select(parent, title, options, value, params, locked = this.locked) {
    const label = node("label", this.host.t(title), "machines-box-field");
    const select = node("select", null, "machines-form-select");
    for (const [id, key] of options) select.add(new Option(this.host.t(key), id));
    select.value = value;
    select.disabled = locked;
    select.onchange = () => {
      const setting = params(select.value);
      select.value = value;
      this.host.runCommand("machines.box.configure", { name: this.component.id, ...setting });
    };
    label.append(select);
    parent.append(label);
    return select;
  }

  async render(parent) {
    const component = this.component;
    const name = component.id;
    const header = node("div", null, "machines-box-header");
    const title = node("strong", component.name);
    title.dataset.i18nSkip = "";
    header.append(node("i", null, "bi bi-" + (component.boxIcon || "box-seam")), title);
    const body = node("section", null, "machines-boxes");
    const status = node("span", this.host.t("Loading…"));
    body.append(status);
    parent.append(header, body);
    try {
      const records = await this.host.runCommand("machines.box.inventory", {});
      if (!body.isConnected) return;
      const box = records?.find(item => item.id === name);
      if (!box) throw new Error("Box removed");
      const running = box.status === "running";
      const paused = box.status === "paused";
      const active = running || paused || box.session?.active;
      const busy = ["creating", "updating", "deleting", "starting", "stopping"].includes(box.status);
      const cleanup = Boolean(box.pending);
      this.busy = busy || cleanup;
      this.locked = busy || active || (cleanup && box.pending?.action !== "configure");
      status.textContent = this.host.t(cleanup && !busy ? "Cleanup required" : box.status);
      header.append(status);
      const action = (label, fn, style = "machines-btn-secondary") => {
        const button = node("button", this.host.t(label), "machines-btn " + style);
        button.type = "button";
        button.onclick = fn;
        header.append(button);
      };
      if (!busy && !cleanup) {
        if (box.desktop) action("Open Desktop", () => this.host.runCommand("machines.box.open", { name, target: "desktop" }));
        if (box.access.terminal) action("Open Terminal", () => this.host.runCommand("machines.box.open", { name, target: "terminal" }));
        if (active) action("Stop", () => this.host.runCommand("machines.box.close", { name, confirm: true }));
        if (!running) action(paused ? "Resume" : "Start", () => this.host.runCommand("machines.box.open", { name }), "machines-btn-primary");
      }
      if (!busy && !active) action("Delete", async () => {
        if (await this.host.confirmDestructive(this.host.t("Delete {name} and its private files?", { name: box.name }),
          { title: this.host.t("Delete"), isDestructive: true })) {
          await this.host.runCommand("machines.box.close", { name, remove: true, confirm: true });
        }
      }, "machines-btn-ghost text-danger");
      this.field(body, "Distribution", box.profile);
      this.field(body, "Workload", this.host.workloads.find(w => w.id === box.workloadId)?.name || box.workloadId);
      this.field(body, "Access", ["network", "display", "clipboard", "terminal"].filter(key => box.access[key])
        .map(key => this.host.t(key[0].toUpperCase() + key.slice(1))).join(" · "));
      const settings = node("section");
      settings.append(node("h3", this.host.t("Settings")));
      body.append(settings);
      for (const id of box.sections || []) panels[id]?.(this, settings, box);
      this.folderRoot = box.access.folderRoot;
      if (box.access.folderRoot) this.folderSettings(settings, component, this.locked);
      const apps = node("section");
      apps.append(node("h3", this.host.t("Apps")));
      if (!box.apps.length) apps.append(node("span", this.host.t("None")));
      for (const app of box.apps) {
        const item = node("div", [app.name || app.id, app.version, app.command].filter(Boolean).join(" · "), "machines-box-field");
        item.dataset.i18nSkip = "";
        apps.append(item);
        if (app.settingsPanel) panels[app.settingsPanel]?.(this, apps, app);
      }
      body.append(apps);
    } catch (error) {
      status.textContent = this.host.t("Unavailable");
      this.log.warn("Unable to load Box details", error);
    }
  }


  folderSettings(row, box, disabled) {
    const host = this.host;
    const panel = document.createElement("details");
    panel.className = "box-folders";
    const summary = document.createElement("summary");
    summary.textContent = host.t("Shared folders") + " (" + (box.box.folders?.length || 0) + ")";
    const list = document.createElement("div");
    const status = document.createElement("small");
    status.setAttribute("role", "status");
    const folders = (box.box.folders || []).map(({ id, mode }) => ({ id, mode }));
    const button = (label, handler, variant = "machines-btn-secondary") => {
      const element = document.createElement("button");
      element.type = "button";
      element.className = "machines-btn " + variant;
      element.textContent = host.t(label);
      element.disabled = disabled;
      element.onclick = handler;
      return element;
    };
    const save = button("Apply access", async () => {
      save.disabled = true;
      // runCommand says what went wrong and answers null: the choice stays and can be tried again.
      if (await host.runCommand("machines.box.configure", { name: box.id, folders }) === null) save.disabled = false;
    }, "machines-btn-primary");
    save.disabled = true;
    const render = () => {
      list.replaceChildren();
      for (const folder of folders) {
        const item = document.createElement("div");
        const label = document.createElement("label");
        const path = document.createElement("bdi");
        path.dataset.i18nSkip = "";
        path.textContent = "~/" + folder.id;
        const mode = document.createElement("select");
        mode.className = "machines-form-select";
        mode.add(new Option(host.t("Read Only"), "ro"));
        mode.add(new Option(host.t("Read and write"), "rw"));
        mode.value = folder.mode;
        mode.disabled = disabled;
        mode.onchange = () => { folder.mode = mode.value; save.disabled = false; };
        label.append(path, mode);
        item.append(label, button("Remove", () => {
          folders.splice(folders.indexOf(folder), 1);
          save.disabled = false;
          render();
        }, "machines-btn-ghost text-danger"));
        list.append(item);
      }
    };
    const add = button("Add folder", async () => {
      status.textContent = "";
      try {
        const selected = await host.showFileSelectorDialog("open-folder");
        if (!selected || !panel.isConnected) return;
        const { home } = await host.rpc("FileManagerRpc.getUserDirectories", {});
        const id = selected.startsWith(home + "/") ? selected.slice(home.length + 1) : selected.startsWith("~/") ? selected.slice(2) : "";
        if (!id || id.split("/").some(part => !part || part.startsWith(".")) ||
            folders.some(item => item.id === id || item.id.startsWith(id + "/") || id.startsWith(item.id + "/"))) {
          status.textContent = host.t("Choose a separate, visible folder inside your home.");
          return;
        }
        folders.push({ id, mode: "ro" });
        save.disabled = false;
        render();
      } catch (error) { host.log?.warn("A folder could not be chosen", { error: error.message }); status.textContent = host.refusal(error, "The folder could not be added. Try again."); }
    });
    render();
    const warning = document.createElement("small");
    warning.textContent = host.t("All apps in this Box can access these folders. Write access includes deleting files.");
    const location = document.createElement("p");
    location.textContent = this.folderRoot;
    location.dataset.i18nSkip = "";
    panel.append(summary, location, warning, list, add, save, status);
    row.append(panel);
  }

}
