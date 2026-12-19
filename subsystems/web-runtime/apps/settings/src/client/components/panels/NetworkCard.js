// This computer's private network, on Settings › Mesh above the peers. It shows the computer's link
// to the account and the mesh (appmage-mesh-network.md §7.5, PAR-5): the §7.6 status object from
// MeshRpc.status. On the AppMage Account page the same card is one row (`summary`) with its status
// badge that opens the Mesh page. It is a collapsible row like Settings › AI Agent
// (helpers/settingsAccordion.js); the technical ids are folded under Details. Turning the mesh on or off is an administrator's: locked with
// Settings like every machine-level control (machineAccountAdmin.js); MeshRpc.setEnabled carries the
// unlock's approval (mesh.manage) and the server, session agent and Root1 check it again. Joining
// and leaving the account stay on the card above; peers and Leave the mesh are on Settings › Mesh.
import { machineLock, machineLockHtml, machineAccountRpc, unlockSettings } from "./helpers/machineAccountAdmin.js";
import { meshStateText, meshTone } from "./helpers/meshState.js";
import { accordionRowHtml, accordionBadgeHtml, bindAccordion, OpenRows } from "./helpers/settingsAccordion.js";

export default class NetworkCard {
  constructor(panel) {
    this.panel = panel;
    this.status = null;
    this.mesh = null;
    this.busy = false;
    this.notice = "";
    this.error = "";
    this.openRows = new OpenRows();
    this.summary = false;
    this.withMesh = true;
  }

  get log() { return this.panel.log; }
  get shell() { return this.panel.shell; }
  t(key, replacements) { return this.panel.t(key, replacements); }
  esc(value) { const n = document.createElement("span"); n.textContent = String(value ?? ""); return n.innerHTML; }

  /**
   * `summary`: one row that opens Settings › Mesh (the AppMage Account page). `withMesh: false`:
   * no mesh row, for the Mesh page, whose own section has the mesh's state and switch.
   */
  async mount(host, { focus = false, summary = false, withMesh = true, mesh = null } = {}) {
    this.host = host;
    this.summary = summary;
    this.withMesh = withMesh;
    // The Mesh page passes the status it just read, so it is not asked for twice.
    this.knownMesh = mesh;
    if (focus) this.openRows.add("network");
    await this.refresh();
    if (focus) this.host?.scrollIntoView?.({ block: "start", behavior: "auto" });
  }

  async load() {
    const read = (method, fallback) => Promise.resolve().then(() => this.shell.rpc(method)).catch((err) => {
      this.log.warn(`${method} failed:`, err?.message || err);
      return fallback;
    });
    const known = this.knownMesh;
    this.knownMesh = null;
    [this.status, this.mesh] = await Promise.all([read("SupernetRpc.getStatus", null), known || this.readMesh()]);
  }

  readMesh() {
    return Promise.resolve().then(() => this.shell.rpc("MeshRpc.status")).catch((err) => {
      this.log.warn("MeshRpc.status failed:", err?.message || err);
      return { ok: false, code: "MESH_UNAVAILABLE", error: err?.message || String(err) };
    });
  }

  /** `status`: a pro-status-changed event's status, so the enrolment is not fetched again. */
  async refresh({ status = null } = {}) {
    if (status && typeof status.enrolled === "boolean") {
      this.status = status;
      this.mesh = await this.readMesh();
    } else await this.load();
    this.paint();
  }

  badge(state, text) {
    return accordionBadgeHtml({ connected: "connected", warning: "warning", offline: "offline" }[state] || "disabled", text);
  }

  /** The badge state for the §7.6 object: connected, warning or disabled. */
  meshBadgeState(mesh) {
    return { on: "connected", warning: "warning" }[meshTone(mesh)] || "disabled";
  }

  /** A status row: label (and a line under it), the value on the right. */
  row(label, valueHtml, descHtml = "") {
    return `<div class="settings-row"><span class="aa-text"><span class="row-label">${this.esc(this.t(label))}</span>${descHtml}</span><span class="aa-controls">${valueHtml}</span></div>`;
  }

  paint() {
    if (!this.host) return;
    const s = this.status;
    // Not joined: the AppMage Account card says so and offers the sign-in; nothing here.
    if (!s?.enrolled) { this.host.innerHTML = ""; return; }
    const mesh = this.mesh || { ok: false, code: "MESH_UNAVAILABLE" };
    const on = mesh.ok !== false && mesh.enabled === true;
    const address = mesh.ok !== false && mesh.state !== "disabled" ? (mesh.addresses || [])[0] : null;
    const meshWords = meshStateText((k, r) => this.t(k, r), mesh);
    if (this.summary) { this.paintSummary(mesh, meshWords, address); return; }
    const lock = machineLock(this.shell);
    const off = lock.locked || this.busy ? "disabled" : "";
    const linked = s.agentConnected === true;
    const link = linked ? this.badge("connected", this.t("Connected")) : this.badge("warning", s.agentLink?.label || this.t("Joined, can't reach the portal"));
    const remote = s.remoteAccessEnabled === true && linked;
    const err = (text) => `<span class="row-desc err">${this.esc(text)}</span>`;
    const meshRow = this.withMesh ? this.row("Mesh",
      `<span data-testid="network-mesh-state">${this.badge(this.meshBadgeState(mesh), meshWords)}</span>
       <button class="settings-btn ${on ? "" : "settings-btn-primary"}" data-human-only data-net-act="${on ? "mesh-off" : "mesh-on"}" ${off}><i class="bi ${on ? "bi-pause-circle" : "bi-play-circle"}" aria-hidden="true"></i> ${this.esc(on ? this.t("Turn the mesh off") : this.t("Turn the mesh on"))}</button>`,
      `${address ? `<span class="row-desc mono">${this.esc(address)}</span>` : ""}${mesh.ok !== false && mesh.error ? err(mesh.error) : ""}`) : "";
    const kv = (label, value) => `<div class="aa-kv"><span>${this.esc(this.t(label))}</span><span class="mono">${this.esc(value || "-")}</span></div>`;
    const body = `
      ${this.withMesh && lock.locked ? `<div class="settings-row">${machineLockHtml(this.shell, lock, (v) => this.esc(v))}</div>` : ""}
      ${this.row("Link to your account", link, linked || !s.agentLink?.reason ? "" : err(s.agentLink.reason))}
      ${meshRow}
      ${this.row("Remote access", this.badge(remote ? "connected" : "disabled", remote ? this.t("Enabled") : this.t("Disabled")))}
      <details class="aa-details" ${this.detailsOpen ? "open" : ""}>
        <summary>${this.esc(this.t("Details"))}</summary>
        <div class="aa-details-body">
          ${kv("Machine ID", s.machineId)}
          ${kv("Subscription", s.subscriptionId)}
          ${kv("Portal", s.portalUrl)}
          <div class="aa-actions"><button class="settings-btn" data-net-act="refresh" ${this.busy ? "disabled" : ""}><i class="bi bi-arrow-clockwise" aria-hidden="true"></i> ${this.esc(this.t("Refresh"))}</button></div>
        </div>
      </details>
      ${this.notice ? `<p class="aa-status ok" data-testid="network-notice">${this.esc(this.notice)}</p>` : ""}
      ${this.error ? `<p class="aa-status err" data-testid="network-error">${this.esc(this.error)}</p>` : ""}`;
    this.host.innerHTML = accordionRowHtml({
      section: "network",
      icon: "bi-hdd-network-fill",
      title: this.t("Private network"),
      subtitle: address || this.t("This computer's link to your AppMage Account"),
      badges: this.withMesh ? this.badge(this.meshBadgeState(mesh), meshWords) : link,
      body,
      open: this.openRows.isOpen("network", false),
      attrs: 'data-testid="network-card"',
    });
    bindAccordion(this.host, this.openRows);
    const details = this.host.querySelector?.(".aa-details");
    details?.addEventListener?.("toggle", () => { this.detailsOpen = details.open; });
    this.host.querySelectorAll("[data-net-act]").forEach((b) => b.addEventListener("click", () => this.act(b.dataset.netAct)));
    this.host.querySelector('[data-act="unlock-settings"]')?.addEventListener("click", async () => { await unlockSettings(this.shell); this.paint(); });
  }

  /** The AppMage Account page's row: the status and address; its details are on the Mesh page. */
  paintSummary(mesh, meshWords, address) {
    this.host.innerHTML = accordionRowHtml({
      section: "network",
      icon: "bi-hdd-network-fill",
      title: this.t("Private network"),
      subtitle: address ? `${address} · ${this.t("Details are on the Mesh page.")}` : this.t("Details are on the Mesh page."),
      badges: `<span data-testid="network-mesh-state">${this.badge(this.meshBadgeState(mesh), meshWords)}</span>`,
      opens: "mesh",
      attrs: 'data-testid="network-card" data-summary="1"',
    });
    bindAccordion(this.host, null, { onOpen: (panel) => this.shell?.openPanel?.(panel) });
  }

  /** refresh | mesh-on | mesh-off. On and off go only while Settings is unlocked (S7). */
  async act(what) {
    if (this.busy) return { ok: false, busy: true };
    if (what === "refresh") { await this.refresh(); return { ok: true }; }
    if (what !== "mesh-on" && what !== "mesh-off") return { ok: false };
    const enabled = what === "mesh-on";
    this.busy = true; this.notice = ""; this.error = "";
    this.paint();
    let out;
    try {
      out = await machineAccountRpc(this.shell, "MeshRpc.setEnabled", { enabled });
      if (out?.locked) this.error = out.error;
      else if (out?.ok === false) this.error = `${enabled ? this.t("Turning the mesh on failed") : this.t("Turning the mesh off failed")}: ${out.error || out.code || ""}`;
      else this.notice = enabled ? this.t("The mesh is on.") : this.t("The mesh is off.");
    } catch (err) {
      this.error = `${enabled ? this.t("Turning the mesh on failed") : this.t("Turning the mesh off failed")}: ${err?.message || err}`;
      out = { ok: false, error: this.error };
    } finally {
      this.busy = false;
    }
    await this.refresh();
    return out;
  }

  destroy() { this.host = null; }
}
