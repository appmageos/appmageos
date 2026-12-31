import { escapeHtml } from "@appmage/app-sdk";
import { attempt } from "./helpers/panelProblems.js";
/**
 * Settings → AI → Models panel (local-ai-engine-architecture.md §7.1).
 *
 * Manages what's actually on disk for the on-device AI engine: browse the catalog, see
 * per-model eligibility ("can this machine even run it") and install state, download or
 * delete a model. Deliberately does NOT let a user pick which model an activity uses --
 * that stays entirely in Settings → AI Agent's routing UI (AiAgentSettingsPanel.js /
 * AiAgentRpc), by explicit scoping instruction. This panel only manages bytes on disk.
 */
// "vision" (image-understanding) and "image" (image-generation) are listed here so they slot
// in with zero further UI work the day real, verified catalog entries exist for them -- as of
// this writing LocalModelCatalog.js has none (only llm/stt/tts/embed), so these two groups
// simply render nothing (see the `rows.length === 0` guard in render()) until that catalog
// research lands. Deliberately NOT fabricated here: guessing a model's HF repo/quant instead of
// verifying it against the real listing is exactly the mistake that shipped a dead TTS download
// URL earlier this same effort (LocalModelDownloadService.js's resolveDownloadSource() header).
const QUALITY_LABELS = { minimal: "Minimal", standard: "Standard", premium: "Premium" };
const KIND_LABELS = { llm: "Chat / Tool Agent (LLM)", stt: "Speech-to-Text", tts: "Text-to-Speech", vision: "Vision", image: "Image Generation", embed: "Embeddings" };
const KIND_ORDER = ["llm", "stt", "tts", "vision", "image", "embed"];

export default class LocalAiModelsPanel {
  static id = "ai-models";
  static label = "AI Models";
  static icon = "bi bi-hdd-stack-fill";
  static position = 211;
  static adminOnly = false;
  static immediate = true; // Each change is saved by the page itself

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    this._confirmingDeleteId = this._confirmingDeleteId || null;
    const data = await shell.rpc("LocalModelsRpc.list");
    this._draw(data, container);
  }

  _draw({ hardware, models, builtIn = [] }, container) {

    const hwStrip = `
      <div class="settings-section lam-hw-strip">
        <div><strong>${this.t("Hardware tier")}:</strong> ${escapeHtml(hardware?.tier || "?")}</div>
        <div><strong>${this.t("RAM available")}:</strong> ${hardware?.ramAvailableMb ? Math.round(hardware.ramAvailableMb / 1024 * 10) / 10 + " GB" : "?"}</div>
        <div><strong>${this.t("GPU")}:</strong> ${escapeHtml(hardware?.gpu ? `${hardware.gpu.vendor} (${Math.round((hardware.gpu.vramMb || 0) / 1024 * 10) / 10} GB)` : this.t("None detected"))}</div>
      </div>`;

    const groups = KIND_ORDER.map((kind) => {
      const rows = models.filter((m) => m.kind === kind);
      if (rows.length === 0) return "";
      return `
        <div class="settings-section">
          <h6 class="lam-kind-title">${this.t(KIND_LABELS[kind] || kind)}</h6>
          ${rows.map((m) => this._renderRow(m)).join("")}
        </div>`;
    }).join("");

    container.innerHTML = `
      <style>
        .lam-hw-strip { display: flex; gap: 24px; flex-wrap: wrap; font-size: var(--os-text-sm); }
        .lam-kind-title { margin-bottom: 10px; opacity: .75; text-transform: uppercase; font-size: var(--os-text-xs); letter-spacing: .04em; }
        .lam-row { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--bs-border-color, rgba(127,127,127,.2)); }
        .lam-row:last-child { border-bottom: none; }
        .lam-row-main { flex: 1 1 auto; min-width: 0; }
        .lam-row-title { font-weight: 500; }
        .lam-tier-badge { font-size: var(--os-text-2xs); opacity: .65; margin-inline-start: 6px; text-transform: capitalize; }
        .lam-row-sub { font-size: var(--os-text-xs); }
        .lam-row-status { flex: 0 0 auto; font-size: var(--os-text-sm); white-space: nowrap; }
        .lam-row-action { flex: 0 0 auto; }
        .lam-badge-installed { color: var(--bs-success, #22c55e); }
        .lam-badge-downloading { color: var(--bs-info, #0dcaf0); }
        .lam-badge-error { color: var(--bs-danger, #dc3545); }
        .lam-badge-blocked { opacity: .6; }
        .lam-badge-waiting { color: var(--bs-warning, #f59e0b); }
        .lam-row-limit { font-size: var(--os-text-xs); color: var(--bs-warning-text-emphasis, var(--bs-warning)); }
        .lam-credits summary { cursor: pointer; font-weight: 500; }
        .lam-credits-row { padding-block: 8px; font-size: var(--os-text-xs); overflow-wrap: anywhere; }
        .lam-link { background: none; border: 0; padding: 0; color: var(--os-accent, var(--bs-primary)); text-decoration: underline; font-size: inherit; }
        .lam-row-reason { font-size: var(--os-text-xs); white-space: normal; max-inline-size: 22rem; }
      </style>
      <div class="lam-root">
        <p class="text-muted">${this.t("Download models are stored locally and run entirely on this device. Pick which model each activity uses in Settings → AI Agent.")}</p>
        ${hwStrip}
        ${groups}
        ${this._renderCredits([...models, ...builtIn])}
      </div>`;
  }

  _renderRow(m) {
    const ramLabel = m.ramRequiredMB ? `${m.quant || ""} · ${(m.ramRequiredMB / 1024).toFixed(1)} GB` : (m.quant || "");
    let statusHtml;
    let actionHtml;
    if (m.state === "downloaded") {
      statusHtml = `<span class="lam-badge lam-badge-installed">● ${this.t("Installed")}</span>`;
      const confirming = this._confirmingDeleteId === m.id;
      actionHtml = confirming
        ? `<button class="btn btn-sm btn-danger lam-delete-btn" data-id="${escapeHtml(m.id)}" data-confirm="1">${this.t("Confirm delete?")}</button>`
        : `<button class="btn btn-sm btn-outline-danger lam-delete-btn" data-id="${escapeHtml(m.id)}">${this.t("Delete")}</button>`;
    } else if (m.state === "downloading" && m.phase === "waiting-for-network") {
      // The transfer is paused until the internet is back and then resumes by itself.
      statusHtml = `<span class="lam-badge lam-badge-downloading lam-badge-waiting">${this.t("Waiting for the internet connection")}</span>`;
      actionHtml = `<button class="btn btn-sm btn-outline-secondary lam-cancel-btn" data-id="${escapeHtml(m.id)}">${this.t("Cancel")}</button>`;
    } else if (m.state === "downloading") {
      statusHtml = `<span class="lam-badge lam-badge-downloading">${this.t("Downloading")}… <span class="lam-progress" data-progress-id="${escapeHtml(m.id)}"></span></span>`;
      actionHtml = `<button class="btn btn-sm btn-outline-secondary lam-cancel-btn" data-id="${escapeHtml(m.id)}">${this.t("Cancel")}</button>`;
    } else if (m.state === "error" && m.errorCode) {
      // A download failure: errorReason is then the server's plain sentence for the code (the
      // translation key), never a URL or tool output.
      statusHtml = `<span class="lam-badge lam-badge-error">⚠ ${this.t("Failed")}</span>
        <div class="lam-row-reason text-muted">${this._escape(this.t(m.errorReason || "The download could not be completed. Try again."))}</div>`;
      actionHtml = m.runnable
        ? `<button class="btn btn-sm btn-outline-primary lam-download-btn" data-id="${escapeHtml(m.id)}">${this.t("Retry")}</button>`
        : "";
    } else if (m.state === "error") {
      // Without a code the reason is a program's own text: it is in the log, not here.
      statusHtml = `<span class="lam-badge lam-badge-error">⚠ ${this.t("Failed")}</span>
        <div class="lam-row-reason text-muted">${this._escape(this.t("The download could not be completed. Try again."))}</div>`;
      actionHtml = m.runnable
        ? `<button class="btn btn-sm btn-outline-primary lam-download-btn" data-id="${escapeHtml(m.id)}">${this.t("Retry")}</button>`
        : "";
    } else if (!m.runnable) {
      statusHtml = `<span class="lam-badge lam-badge-blocked" title="${escapeHtml(m.eligibilityReason)}">⊘ ${this.t("Not eligible")}</span>`;
      actionHtml = `<button class="btn btn-sm btn-outline-secondary" disabled title="${escapeHtml(m.eligibilityReason)}">${this.t("Download")}</button>`;
    } else {
      statusHtml = `<span class="lam-badge lam-badge-available">○ ${this.t("Not downloaded")}</span>`;
      actionHtml = `<button class="btn btn-sm btn-outline-primary lam-download-btn" data-id="${escapeHtml(m.id)}">${this.t("Download")}</button>`;
    }

    // A model that is no longer offered goes on working where it is; say what follows it.
    const follows = { name: m.retired?.replacedBy };
    const retiredText = m.kind === "tts"
      ? this.t("This voice still works but is no longer offered. A new default voice is available: {name}", follows)
      : this.t("This model still works but is no longer offered. A new default model is available: {name}", follows);
    const retired = m.retired ? `<div class="lam-row-sub">${escapeHtml(retiredText)}</div>` : "";

    return `
      <div class="lam-row" data-model-row="${escapeHtml(m.id)}">
        <div class="lam-row-main">
          <div class="lam-row-title">${escapeHtml(m.id)} ${m.qualityTier ? `<span class="lam-tier-badge">${escapeHtml(this.t(QUALITY_LABELS[m.qualityTier] || m.qualityTier))}</span>` : ""}</div>
          <div class="lam-row-sub text-muted">${escapeHtml(ramLabel)}</div>
          ${this._renderLimits(m.rights)}
          ${retired}
        </div>
        <div class="lam-row-status">${statusHtml}</div>
        <div class="lam-row-action">${actionHtml}</div>
      </div>`;
  }

  _link(address, text) {
    return `<button type="button" class="lam-link" data-address="${escapeHtml(address)}">${escapeHtml(text)}</button>`;
  }

  /** The licence, and in plain words what limits the use of a model: in its row, so before a download. */
  _renderLimits(rights) {
    if (!rights) return "";
    const license = `<div class="lam-row-sub text-muted">${escapeHtml(this.t("Licence: {name}", { name: rights.license }))}</div>`;
    return license + rights.limits.map((limit) => {
      const text = limit.kind === "revenue"
        ? this.t("Companies above a yearly revenue named in the licence may not use this model commercially.")
        : this.t("Trained on data that may only be used for research ({name}). Check this before you use it commercially.", { name: limit.name });
      return `<div class="lam-row-limit"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i> ${escapeHtml(text)} ${this._link(limit.source, this.t("Read the terms"))}</div>`;
    }).join("");
  }

  _renderCredits(models) {
    const rows = models.filter((m) => m.rights).map(({ id, rights }) => `
      <div class="lam-credits-row">
        <strong>${escapeHtml(id)}</strong>
        <div>${this._link(rights.source, this.t("Licence: {name}", { name: rights.license }))}</div>
        <div>${escapeHtml(this.t("Trained on: {data}", { data: this.t(rights.data.about) }))} ${this._link(rights.data.source, this.t("Source"))}</div>
        ${rights.data.published ? "" : `<div class="text-muted">${escapeHtml(this.t("The publisher doesn't say in detail what this model was trained on."))}</div>`}
        ${rights.credits.length ? `<div>${escapeHtml(this.t("Thanks to: {names}", { names: rights.credits.join("; ") }))}</div>` : ""}
      </div>`).join("");
    return rows ? `<details class="settings-section lam-credits"${this._creditsOpen ? " open" : ""}><summary>${escapeHtml(this.t("Licences and credits of the AI models"))}</summary>${rows}</details>` : "";
  }

  _escape(text) { return escapeHtml(text); }

  async bindEvents(shell, container) {
    container.querySelectorAll(".lam-download-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        btn.disabled = true;
        try {
          // While trying AppMageOS the model is kept in memory; the server asks first when it is large.
          await shell.withLiveSpaceConfirm((spaceConfirmed) => shell.rpc("LocalModelsRpc.download", { id, ...(spaceConfirmed ? { spaceConfirmed } : {}) }));
        } catch (err) {
          this.log?.warn?.("LocalAiModelsPanel: download failed to start", { id, code: err?.code, error: err?.message });
          if (err?.code === "LIVE_SPACE_TOO_LARGE") await shell.alertDialog(this.t(err.message), { title: shell.t("Little memory left") });
          else await shell.alertDialog(this.t("The download could not be started. Try again in a moment."), { title: this.t("That didn't work") });
        }
        await this.render(shell, container);
        await this.bindEvents(shell, container);
        this._startPolling(shell, container);
      });
    });

    container.querySelectorAll(".lam-link").forEach((link) => {
      link.addEventListener("click", () => attempt(shell, this.t("The link could not be opened."), () => shell.rpc("DesktopAppRegistryRpc.openUrl", { url: link.dataset.address }), { button: link }));
    });
    // The page is drawn again while a download runs: the credits stay open.
    container.querySelector(".lam-credits")?.addEventListener("toggle", (event) => { this._creditsOpen = event.target.open; });

    // Cancel stops the transfer and any wait for the internet connection.
    container.querySelectorAll(".lam-cancel-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await attempt(shell, this.t("The download could not be cancelled. Try again."), () => shell.rpc("LocalModelsRpc.cancelDownload", { id: btn.dataset.id }), { button: btn });
        await this.render(shell, container);
        await this.bindEvents(shell, container);
      });
    });

    container.querySelectorAll(".lam-delete-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        if (btn.dataset.confirm !== "1") {
          this._confirmingDeleteId = id;
          await this.render(shell, container);
          await this.bindEvents(shell, container);
          return;
        }
        this._confirmingDeleteId = null;
        btn.disabled = true;
        try {
          await shell.rpc("LocalModelsRpc.deleteModel", { id });
        } catch (err) {
          this.log?.warn?.("LocalAiModelsPanel: delete failed", { id, code: err?.code, error: err?.message });
          await shell.alertDialog(err?.code === "MODEL_OF_ANOTHER_ACCOUNT"
            ? this.t("Another account on this computer downloaded this model, so only that account can delete it.")
            : this.t("The model could not be deleted. Try again."), { title: this.t("Could not delete") });
        }
        await this.render(shell, container);
        await this.bindEvents(shell, container);
      });
    });

    this._startPolling(shell, container);
  }

  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("LocalAiModelsPanel") : console);
  }

  // Every action here (download/delete) commits immediately via its own RPC call -- there is
  // no separate draft/save step, so this just satisfies the standalone panel contract that
  // every Settings panel implements save(shell) (tests/settings-panels-contract.test.js).
  async save() { return { success: true }; }

  /** No panel-level destroy lifecycle exists in OsSettingsShell (confirmed: it just swaps
   * activePanelInstance), so this loop's own exit condition is `container.isConnected` --
   * once the user switches tabs, this element is detached and the loop stops itself on its
   * next tick instead of leaking a timer for the life of the Settings window. Polls (rather
   * than a socket listener) since progress is only needed while this exact panel is open, and
   * polling needs no subscribe/unsubscribe bookkeeping to get that lifecycle right. */
  _startPolling(shell, container) {
    if (this._polling) return;
    if (!container.querySelector(".lam-badge-downloading")) return;
    this._polling = true;
    const tick = async () => {
      if (!container.isConnected) { this._polling = false; return; }
      if (!container.querySelector(".lam-badge-downloading")) { this._polling = false; return; }
      // A read that failed once leaves the page as it is; the next one shows the progress again.
      try {
        const data = await shell.rpc("LocalModelsRpc.list");
        if (!container.isConnected) { this._polling = false; return; }
        this._draw(data, container);
        await this.bindEvents(shell, container);
      } catch (err) {
        this.log?.warn?.("LocalAiModelsPanel: progress not read", { error: err?.message });
      }
      setTimeout(tick, 1200);
    };
    setTimeout(tick, 1200);
  }
}
