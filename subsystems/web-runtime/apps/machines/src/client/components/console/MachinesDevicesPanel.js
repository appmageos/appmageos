import { escapeHtml } from "@appmage/app-sdk";
import { hostUsbDevices } from "../hostUsb.js";
import { refusalWords } from "../../MachinesWords.js";

const GIB = 1024 ** 3;
/** What a person reads when a change of a machine's hardware or devices did not work, or isn't done yet. */
export const changeRefusal = (error, t) => refusalWords(error, t, "This could not be changed. Try again.");

/**
 * MachinesDevicesPanel — the installer disc, shared folders and USB devices of one VM or system container, with what puts them
 * in and takes them out (docs/usage.md, "Discs, folders and USB devices"). It stays the same element while the view around it is
 * drawn again, so a folder that is being set up isn't lost.
 */
export class MachinesDevicesPanel {
  constructor(host, log) {
    this.host = host;
    this.log = log;
    this.el = document.createElement("section");
    this.el.className = "machines-devices";
    this.component = null;
    this.reset();
  }

  t(text, values) { return this.host.t(text, values); }

  reset() { Object.assign(this, { found: null, failed: false, folder: null, usb: null, busy: false, said: "" }); }

  setComponent(component) {
    if (component?.id !== this.component?.id) { this.reset(); this.component = component; this.render(); }
    this.component = component;
    this.el.hidden = !["incus-vm", "incus-container"].includes(component?.runtimeType);
    if (!this.el.hidden) this.refresh();
  }

  async refresh() {
    const id = this.component.id;
    if (this.reading === id) { this.again = true; return; }
    this.reading = id;
    let found = null;
    try { found = await this.host.rpc("MachinesComponentRpc.listDevices", { id }); } catch (error) {
      this.log.warn("The devices of a machine could not be read", { code: error?.code, error: error?.message });
    }
    if (this.reading === id) this.reading = null;
    if (this.destroyed || this.component?.id !== id) return;
    const news = JSON.stringify([found, !found]) !== JSON.stringify([this.found, this.failed]);
    Object.assign(this, { found, failed: !found });
    if (news) this.render();
    if (this.again) { this.again = false; this.refresh(); }
  }

  /** Run one of the Machines commands. A refusal is said below the list, and what was being set up stays. */
  async change(command, input, done) {
    if (this.busy) return;
    const id = this.component.id;
    Object.assign(this, { busy: true, said: "" });
    this.render();
    let said = "", worked = false;
    try {
      const result = await this.host.executeCommand(command, { id, ...input });
      worked = true;
      if (result?.stillRunning) said = this.t("This takes longer than usual and goes on by itself. Machines shows it below until it is done.");
    } catch (error) {
      this.log.warn("A device of a machine could not be changed", { command, code: error?.code, error: error?.message });
      said = changeRefusal(error, text => this.t(text));
    }
    this.busy = false;
    if (this.destroyed || this.component?.id !== id) return;
    if (worked) Object.assign(this, done || {});
    this.said = said;
    this.render();
    await this.refresh();
  }

  async pick(mode, filters) {
    try { return await this.host.showFileSelectorDialog(mode, filters); } catch (error) {
      this.log.warn("The file chooser could not be opened", { error: error?.message });
      this.said = this.t("The file chooser could not be opened. Try again.");
      this.render();
      return null;
    }
  }

  async insertDisc() {
    const path = await this.pick("open-file", [".iso"]);
    if (path) await this.change("machines.component.iso.insert", { path });
  }

  async chooseFolder() {
    const path = await this.pick("open-folder", []);
    if (!path) return;
    const name = path.replace(/\/+$/u, "").split("/").pop().replace(/\s+/gu, "-") || "shared";
    Object.assign(this, { folder: { path, guestPath: `/mnt/${name}`, readOnly: true }, usb: null, said: "" });
    this.render();
    this.el.querySelector("#machine-folder-place")?.focus();
  }

  async chooseUsb() {
    const id = this.component.id;
    Object.assign(this, { usb: { looking: true }, folder: null, said: "" });
    this.render();
    let usb;
    try { usb = { devices: await hostUsbDevices((...call) => this.host.rpc(...call)) }; } catch (error) {
      this.log.warn("The USB devices could not be read", { code: error?.code, error: error?.message });
      usb = { failed: true };
    }
    if (this.destroyed || this.component?.id !== id) return;
    this.usb = usb;
    this.render();
  }

  rowHtml(item) {
    const t = text => escapeHtml(this.t(text));
    const off = this.busy ? "disabled" : "";
    const [icon, title, detail, action] = {
      iso: ["bi-disc", this.t("Installer disc"), item.path, this.t("Eject")],
      folder: ["bi-folder-symlink", this.t("Shared folder"), `${item.path} → ${item.guestPath}`, this.t("Stop sharing")],
      usb: ["bi-usb-symbol", this.t("USB device"), this.usbName(item.usb), this.t("Disconnect")]
    }[item.kind];
    return `<li class="machines-device">
      <i class="bi ${escapeHtml(icon)}" aria-hidden="true"></i>
      <div class="machines-device-text"><strong>${escapeHtml(title)}</strong><span data-i18n-skip>${escapeHtml(detail)}</span>
        ${item.readOnly ? `<small>${t("Read Only")}</small>` : ""}
        ${item.kind === "iso" ? `<label><input type="checkbox" class="action-start-from" data-path="${escapeHtml(item.path)}" ${item.startsFrom ? "checked" : ""} ${off} /> ${t("Start from this disc at the next start")}</label>` : ""}</div>
      <button type="button" class="machines-btn machines-btn-secondary action-remove-device" data-device="${escapeHtml(item.device)}" aria-label="${escapeHtml(`${action}: ${detail}`)}" ${off}>${escapeHtml(action)}</button>
    </li>`;
  }

  usbName(id) {
    const name = this.usb?.devices?.find(device => device.id === id)?.name;
    return name ? `${name} (${id})` : id;
  }

  usbHtml() {
    const t = text => escapeHtml(this.t(text));
    const { looking, failed, devices = [] } = this.usb;
    if (looking) return `<p role="status">${t("Looking for USB devices…")}</p>`;
    if (failed) return `<p role="status">${t("The USB devices could not be read. Try again.")}</p>`;
    const connected = new Set((this.found?.devices || []).map(item => item.usb));
    const free = devices.filter(device => !connected.has(device.id));
    if (!free.length) return `<p role="status">${t("No USB device found. Plug it in, then look again.")}</p>`;
    return `<p>${t("Choose the device to connect. While it is connected to the machine, this computer can't use it. Keep the keyboard and mouse you are using now.")}</p>
      <div class="vm-usb-found" role="group" aria-label="${t("USB devices on this computer")}">${free.map(({ id, name }) =>
    `<button type="button" class="machines-btn machines-btn-secondary usb-pill" data-usb="${escapeHtml(id)}" ${this.busy ? "disabled" : ""}><span data-i18n-skip>${escapeHtml(name)}</span> <small>${escapeHtml(id)}</small></button>`).join("")}</div>`;
  }

  folderHtml() {
    const t = text => escapeHtml(this.t(text));
    const { path, guestPath, readOnly } = this.folder;
    return `<div class="machines-device-form">
      <p><strong>${t("Folder")}</strong> <span data-i18n-skip>${escapeHtml(path)}</span></p>
      <label for="machine-folder-place">${t("Place in the machine")}</label>
      <input type="text" class="machines-form-input" id="machine-folder-place" value="${escapeHtml(guestPath)}" />
      <label><input type="checkbox" id="machine-folder-read-only" ${readOnly ? "checked" : ""} /> ${t("The machine can read the folder but not change it")}</label>
      <div class="machines-device-actions">
        <button type="button" class="machines-btn machines-btn-primary action-share" ${this.busy ? "disabled" : ""}>${t("Share folder")}</button>
        <button type="button" class="machines-btn machines-btn-ghost action-cancel-folder">${t("Cancel")}</button>
      </div></div>`;
  }

  render() {
    if (this.destroyed) return;
    this.readFolder();
    const t = text => escapeHtml(this.t(text));
    const can = this.found?.can || [];
    const list = this.found?.devices || [];
    const why = this.found?.unavailable || {};
    const button = (kind, action, icon, text) => (can.includes(kind) ? `<button type="button" class="machines-btn machines-btn-secondary ${action}" ${this.busy || why[kind] ? "disabled" : ""}><i class="bi ${icon}" aria-hidden="true"></i> ${t(text)}</button>` : "");
    this.el.innerHTML = `<h3>${t("Discs, folders and USB devices")}</h3>
      ${this.failed ? `<p role="status">${t("What is connected could not be read.")} <button type="button" class="machines-btn machines-btn-ghost action-read-again">${t("Try again")}</button></p>` : ""}
      ${this.found && !list.length ? `<p>${t("Nothing is connected.")}</p>` : ""}
      ${list.length ? `<ul>${list.map(item => this.rowHtml(item)).join("")}</ul>` : ""}
      <div class="machines-device-actions">
        ${button("iso", "action-insert-disc", "bi-disc", list.some(item => item.kind === "iso") ? "Change disc…" : "Insert disc…")}
        ${button("folder", "action-choose-folder", "bi-folder-plus", "Share a folder…")}
        ${button("usb", "action-choose-usb", "bi-usb-plug", "Connect a USB device…")}
      </div>
      ${why.usb ? `<p role="note">${escapeHtml(this.t(why.usb))}</p>` : ""}
      ${this.folder ? this.folderHtml() : ""}
      ${this.usb ? this.usbHtml() : ""}
      ${this.said ? `<p class="machines-device-refusal" role="alert">${escapeHtml(this.said)}</p>` : ""}`;
    const on = (selector, type, work) => this.el.querySelectorAll(selector).forEach(node => node.addEventListener(type, () => work(node)));
    on(".action-read-again", "click", () => this.refresh());
    on(".action-insert-disc", "click", () => this.insertDisc());
    on(".action-choose-folder", "click", () => this.chooseFolder());
    on(".action-choose-usb", "click", () => this.chooseUsb());
    on(".action-start-from", "change", box => this.change("machines.component.iso.insert", { path: box.dataset.path, startFrom: box.checked }));
    on(".action-remove-device", "click", node => this.change("machines.component.device.detach", { device: node.dataset.device }));
    on(".usb-pill", "click", node => this.change("machines.component.usb.connect", { usb: node.dataset.usb }, { usb: null }));
    on(".action-cancel-folder", "click", () => { this.folder = null; this.said = ""; this.render(); });
    on(".action-share", "click", () => { this.readFolder(); this.change("machines.component.folder.add", { ...this.folder }, { folder: null }); });
  }

  /** Keep what is typed in the folder form before the panel is drawn again. */
  readFolder() {
    const place = this.folder && this.el.querySelector("#machine-folder-place");
    if (place) Object.assign(this.folder, { guestPath: place.value.trim(), readOnly: this.el.querySelector("#machine-folder-read-only").checked });
  }

  destroy() { this.destroyed = true; this.el.remove(); }
}

/** Whole GiB of a machine's disk, or null when it has no size of its own. */
export const diskGbOf = component => {
  const bytes = component?.runtimeType === "podman-container" ? null : component?.hardware?.disk?.sizeBytes;
  return typeof bytes === "number" && bytes > 0 ? Math.round(bytes / GIB) : null;
};
