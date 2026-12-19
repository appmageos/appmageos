/**
 * The AppMage mesh on this computer (spec §7.6, P1-AC14).
 *
 * Anyone sees the status object (MeshRpc.status) and the peers (MeshRpc.peers). Turning the mesh
 * on or off and leaving it are an administrator's, behind the Settings lock like the other
 * machine-level controls: locked, they show the lock and Unlock; unlocked, they carry the unlock's
 * approval (mesh.manage) and the server, session agent and Root1 check it again.
 */
import { machineLock, machineLockHtml, unlockSettings } from "./helpers/machineAccountAdmin.js";
import { meshStateText, meshTone } from "./helpers/meshState.js";
import NetworkCard from "./NetworkCard.js";
import { ACCORDION_PAGE_STYLE } from "./helpers/settingsAccordion.js";

export { meshStateText, meshTone };

export default class MeshPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.Logger) ? new window.Logger("MeshPanel") : { warn() {}, info() {}, error() {} });
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    return String(key).replace(/\{(\w+)\}/g, (all, k) => (replacements && k in replacements ? String(replacements[k]) : all));
  }

  static id = "mesh";
  static label = "Mesh";
  static icon = "bi bi-diagram-3";
  static position = 125;
  static keywords = ["mesh", "private network", "peers", "supernet", "vpn"];
  static immediate = true; // Turning the mesh on/off is saved at once by the page

  async render(shell, container, options = {}) {
    this.shell = shell;
    if (options?.section === "network") this._focusNetwork = true;
    const status = await this._read(shell, "MeshRpc.status");
    const peers = status?.ok !== false && status?.enabled ? await this._read(shell, "MeshRpc.peers") : null;
    await this._render(shell, container, status, peers);
  }

  async _read(shell, method) {
    try {
      return await shell.rpc(method, {});
    } catch (err) {
      this.log.warn(`${method} failed`, err?.message || err);
      return { ok: false, code: "MESH_UNAVAILABLE", error: err?.message || String(err) };
    }
  }

  _esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[c]);
  }

  _detailsHtml(status) {
    if (status.ok === false) {
      const why = status.code === "MESH_OFF"
        ? this.t("The mesh isn't running on this computer. It starts when this computer joins an AppMage Account, or when an administrator turns it on.")
        : this.t("The mesh status can't be read right now: {error}", { error: status.error || status.code || "" });
      return `<p class="settings-help" data-testid="mesh-why">${this._esc(why)}</p>`;
    }
    const rows = [
      [this.t("Name"), status.dnsName || status.name || this.t("Not assigned yet")],
      [this.t("Addresses"), (status.addresses || []).join(", ") || this.t("Not assigned yet")],
      [this.t("Peers online"), this.t("{online} of {total}", { online: status.peersOnline ?? 0, total: status.peerCount ?? 0 })],
      [this.t("Policy version"), status.policy?.version ? String(status.policy.version) : this.t("None yet")],
    ];
    const notes = [];
    if (status.lkg) notes.push(this.t("Running on the last map it received; the portal can't be reached."));
    if (status.state === "revoked") notes.push(this.t("This computer was removed from the mesh. An administrator of the account can let it join again."));
    if (status.error) notes.push(this.t("Problem: {error}", { error: status.error }));
    return `
      <dl class="mesh-facts">
        ${rows.map(([k, v]) => `<div class="mesh-fact"><dt>${this._esc(k)}</dt><dd data-i18n-skip>${this._esc(v)}</dd></div>`).join("")}
      </dl>
      ${notes.map((n) => `<p class="settings-help mesh-note" data-testid="mesh-note">${this._esc(n)}</p>`).join("")}`;
  }

  _pathText(path) {
    if (path === "direct") return this.t("Direct");
    if (path === "relayed") return this.t("Relayed");
    return this.t("Not reached yet");
  }

  _peersHtml(peers) {
    if (!peers) return "";
    if (peers.ok === false) return `<p class="settings-help">${this._esc(this.t("The peer list can't be read right now."))}</p>`;
    const list = peers.peers || [];
    if (!list.length) return `<p class="settings-help" data-testid="mesh-no-peers">${this._esc(this.t("No other computers of this account are on the mesh yet."))}</p>`;
    return `<ul class="mesh-peers" data-testid="mesh-peers">${list.map((p) => `
      <li class="mesh-peer" tabindex="0">
        <i class="bi ${p.path === "none" ? "bi-circle" : "bi-circle-fill"} mesh-peer-dot mesh-path-${this._esc(p.path)}" aria-hidden="true"></i>
        <span class="mesh-peer-name" data-i18n-skip>${this._esc(p.name || p.dnsName)}</span>
        <span class="mesh-peer-address" data-i18n-skip>${this._esc((p.addresses || [])[0]?.split("/")[0] || "")}</span>
        <span class="mesh-peer-path">${this._esc(this._pathText(p.path))}${p.shared ? ` · ${this._esc(this.t("Shared"))}` : ""}</span>
      </li>`).join("")}</ul>`;
  }

  _render(shell, container, status, peers) {
    const lock = machineLock(shell);
    const tone = meshTone(status);
    const on = status?.ok !== false && status?.enabled;
    const canLeave = status?.ok !== false && status?.raw?.enrolled !== false && status?.state !== "revoked";
    container.innerHTML = "";
    const root = document.createElement("div");
    root.className = "settings-device-panel mesh-panel";
    root.innerHTML = `
      <style>
        .mesh-panel .mesh-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
        .mesh-panel .mesh-title { display: flex; align-items: center; gap: 10px; min-inline-size: 0; }
        .mesh-panel .mesh-title i { font-size: var(--os-text-xl); color: var(--os-accent); }
        .mesh-panel .mesh-badge { display: inline-flex; align-items: center; gap: 6px; padding-block: 3px; padding-inline: 10px; border-radius: var(--os-radius-pill, var(--os-radius-md)); font-size: var(--os-text-xs); font-weight: 600; background: var(--os-surface-3); color: var(--os-text-secondary); }
        .mesh-panel .mesh-badge.on { background: color-mix(in srgb, var(--os-success) 18%, transparent); color: var(--os-success); }
        .mesh-panel .mesh-badge.warning { background: color-mix(in srgb, var(--os-warning) 18%, transparent); color: var(--os-warning); }
        .mesh-panel .mesh-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: 10px; margin-block: 12px 0; margin-inline: 0; }
        .mesh-panel .mesh-fact { padding: 10px 12px; border-radius: var(--os-radius-sm); background: var(--os-surface-2); min-inline-size: 0; }
        .mesh-panel .mesh-fact dt { font-size: var(--os-text-xs); color: var(--os-text-secondary); font-weight: 600; }
        .mesh-panel .mesh-fact dd { margin: 4px 0 0; font-size: var(--os-text-sm); color: var(--os-text-primary); overflow-wrap: anywhere; }
        .mesh-panel .mesh-actions { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-block-start: 14px; padding-block-start: 14px; border-block-start: 1px solid var(--os-border-color); }
        .mesh-panel .mesh-actions .settings-btn { min-block-size: 34px; transition: transform var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
        .mesh-panel .mesh-actions .settings-btn:hover:not(:disabled) { transform: translateY(-1px); }
        .mesh-panel .mesh-actions .settings-btn:active:not(:disabled) { transform: scale(0.97); }
        .mesh-panel .mesh-peers { list-style: none; margin: 10px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
        .mesh-panel .mesh-peer { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; gap: 10px; padding: 8px 12px; border-radius: var(--os-radius-sm); transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
        .mesh-panel .mesh-peer:hover, .mesh-panel .mesh-peer:focus-visible { background: var(--os-surface-2); }
        .mesh-panel .mesh-peer:active { transform: scale(0.99); }
        .mesh-panel .mesh-peer-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .mesh-panel .mesh-peer-address, .mesh-panel .mesh-peer-path { font-size: var(--os-text-xs); color: var(--os-text-secondary); }
        .mesh-panel .mesh-peer-dot { font-size: var(--os-text-xs); color: var(--os-text-secondary); }
        .mesh-panel .mesh-path-direct { color: var(--os-success); }
        .mesh-panel .mesh-path-relayed { color: var(--os-warning); }
        .mesh-panel #mesh-network-card-host { margin-block: 16px; }
        .mesh-panel #mesh-network-card-host:empty { display: none; }
        ${ACCORDION_PAGE_STYLE}
        @media (max-width: 560px) {
          .mesh-panel .mesh-peer { grid-template-columns: auto minmax(0, 1fr); }
          .mesh-panel .mesh-peer-address, .mesh-panel .mesh-peer-path { grid-column: 2; }
          .mesh-panel .mesh-actions .settings-btn { flex: 1 1 100%; justify-content: center; }
        }
      </style>
      <div class="settings-group glass">
        <div class="mesh-head">
          <div class="mesh-title">
            <i class="bi bi-diagram-3" aria-hidden="true"></i>
            <h3 class="group-title" data-i18n="Mesh">${this._esc(this.t("Mesh"))}</h3>
          </div>
          <span class="mesh-badge ${tone}" data-testid="mesh-state" role="status">${this._esc(meshStateText((k, r) => this.t(k, r), status))}</span>
        </div>
        <p class="settings-help" data-i18n="The private network between this account's computers. Each computer reaches only what the account's policy allows.">${this._esc(this.t("The private network between this account's computers. Each computer reaches only what the account's policy allows."))}</p>
        ${this._detailsHtml(status)}
        <div class="mesh-actions">
          <button id="mesh-toggle-btn" data-human-only class="settings-btn ${on ? "" : "settings-btn-primary"}" ${lock.locked ? "disabled" : ""}>
            <i class="bi ${on ? "bi-pause-circle" : "bi-play-circle"}" aria-hidden="true"></i> ${this._esc(on ? this.t("Turn off") : this.t("Turn on"))}
          </button>
          ${canLeave ? `<button id="mesh-leave-btn" data-human-only class="settings-btn settings-btn-danger" ${lock.locked ? "disabled" : ""}>
            <i class="bi bi-box-arrow-right" aria-hidden="true"></i> ${this._esc(this.t("Leave the mesh"))}
          </button>` : ""}
          ${machineLockHtml(shell, lock, (v) => this._esc(v))}
        </div>
        <div id="mesh-error" role="alert" class="settings-help hidden" style="color: var(--os-danger);"></div>
      </div>
      <div id="mesh-network-card-host" class="settings-accordion-page"></div>
      ${on ? `<div class="settings-group glass">
        <h3 class="group-title" data-i18n="Peers">${this._esc(this.t("Peers"))}</h3>
        ${this._peersHtml(peers)}
      </div>` : ""}`;

    root.querySelector("#mesh-toggle-btn")?.addEventListener("click", (e) => this.setEnabled(shell, root, !on, e.currentTarget));
    root.querySelector("#mesh-leave-btn")?.addEventListener("click", (e) => this.leave(shell, root, e.currentTarget));
    root.querySelector('[data-act="unlock-settings"]')?.addEventListener("click", async () => {
      await unlockSettings(shell);
      if (root.parentElement) await this.render(shell, root.parentElement);
    });
    container.appendChild(root);
    return this._mountNetworkCard(root, status);
  }

  /**
   * This computer's private network (its link to the account, remote access, and its ids under
   * Details), as one collapsible row above the peers. The mesh's own state and
   * switch are this page's section above, so the row has no second mesh switch.
   */
  _mountNetworkCard(root, mesh) {
    this.networkCard?.destroy?.();
    const host = root.querySelector("#mesh-network-card-host");
    if (!host) return;
    this.networkCard = new NetworkCard(this);
    const focus = Boolean(this._focusNetwork);
    this._focusNetwork = false;
    return this.networkCard.mount(host, { withMesh: false, focus, mesh }).catch((err) => this.log.warn("Private network row failed:", err?.message || err));
  }

  destroy() {
    this.networkCard?.destroy?.();
    this.networkCard = null;
  }

  _showError(root, message) {
    const el = root.querySelector("#mesh-error");
    if (!el) return;
    el.textContent = message;
    el.classList.remove("hidden");
  }

  /** An administrator action: only while unlocked, with the unlock's approval; then show the new state. */
  async _admin(shell, root, button, method, params, words) {
    if (!shell?.elevationToken) {
      this._showError(root, this.t("Settings is locked. Unlock Settings, then try again."));
      return { ok: false, locked: true };
    }
    try {
      const run = () => shell.rpc(method, params, { elevationToken: shell.elevationToken });
      const out = typeof shell.runPanelOperation === "function"
        ? await shell.runPanelOperation({ button, loadingText: words.loading, successText: words.done, errorPrefix: words.failed }, run)
        : await run();
      if (out?.ok === false) {
        this._showError(root, out.error || out.code || words.failed);
        return out;
      }
      if (root.parentElement) await this.render(shell, root.parentElement);
      return out || { ok: true };
    } catch (err) {
      this._showError(root, `${words.failed}: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    }
  }

  setEnabled(shell, root, enabled, button) {
    return this._admin(shell, root, button, "MeshRpc.setEnabled", { enabled }, enabled
      ? { loading: this.t("Turning on..."), done: this.t("The mesh is on."), failed: this.t("Turning the mesh on failed") }
      : { loading: this.t("Turning off..."), done: this.t("The mesh is off."), failed: this.t("Turning the mesh off failed") });
  }

  async leave(shell, root, button) {
    const message = this.t("Leave the mesh? This computer's mesh keys are wiped and the other computers stop reaching it. It joins again by itself with new keys.");
    const options = { title: this.t("Leave the mesh"), labels: { primary: this.t("Leave the mesh"), secondary: this.t("Cancel") } };
    const confirm = shell.destructiveDialog || ((m, o) => shell.confirmDialog?.(m, { ...o, isDestructive: true }));
    if (!(await confirm?.call(shell, message, options))) return { ok: false, cancelled: true };
    return this._admin(shell, root, button, "MeshRpc.leave", {}, { loading: this.t("Leaving..."), done: this.t("This computer left the mesh."), failed: this.t("Leaving the mesh failed") });
  }

  async save() {
    return { success: true };
  }
}
