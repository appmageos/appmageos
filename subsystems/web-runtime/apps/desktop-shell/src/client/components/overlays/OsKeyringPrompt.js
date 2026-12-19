import { DesktopComponentBase } from "@appmage/app-sdk/component";

// Keyring spec §7.5: prompt details come from any D-Bus client (labels, collection names, process
// names), so they are text, never markup, in this privileged overlay.
const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
export const escapePromptText = value => String(value ?? "").replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);

export class OsKeyringPrompt extends DesktopComponentBase {
  constructor(appClient, config = {}) {
    super(appClient, config);
    this.promptData = null;
  }

  showPrompt(data) {
    this.log.info("showPrompt data:", data);
    this.promptData = data;
    this.renderContent();
  }

  renderContent() {
    if (!this.root || !this.promptData) return;
    
    const { promptId, promptType } = this.promptData;
    const raw = this.promptData.details || {};
    const details = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, escapePromptText(value)]));
    
    let title = "Keyring Authorization";
    let body = "";
    
    if (promptType === "authorize") {
      const typeStr = details.type === "write_secret" ? "write" : "read";
      title = "Access Authorization Required";
      body = `
        <div class="prompt-icon">🛡️</div>
        <p class="prompt-text">
          Application <strong class="app-highlight">${details.callerName || "Unknown"}</strong> 
          requests permission to <strong>${typeStr}</strong> credential 
          <em class="secret-highlight">"${details.itemLabel || "Secret"}"</em> in database <strong>${details.collection}</strong>.
        </p>
        <div class="prompt-actions">
          <button class="os-btn os-btn-secondary btn-deny">${this.t("Deny")}</button>
          <button class="os-btn os-btn-primary btn-allow-once">${this.t("Allow Once")}</button>
          <button class="os-btn os-btn-primary btn-allow-always">${this.t("Always Allow")}</button>
        </div>
      `;
    } else if (promptType === "unlock") {
      title = "Unlock Keyring Database";
      body = `
        <div class="prompt-icon">🔑</div>
        <p class="prompt-text">
          Enter the master passphrase to unlock <strong>${details.name}</strong>.
        </p>
        <div class="prompt-input-group">
          <input type="password" class="os-input prompt-passphrase" placeholder="${this.t("Passphrase")}" autofocus>
          <div class="error-message" style="display: none;"></div>
        </div>
        <div class="prompt-actions">
          <button class="os-btn os-btn-secondary btn-cancel">${this.t("Cancel")}</button>
          <button class="os-btn os-btn-primary btn-unlock">${this.t("Unlock")}</button>
        </div>
      `;
    } else if (promptType === "create") {
      title = "Set Master Passphrase";
      body = `
        <div class="prompt-icon">🆕</div>
        <p class="prompt-text">
          Create a secure master passphrase for the new database <strong>${details.label}</strong>.
        </p>
        <div class="prompt-input-group">
          <input type="password" class="os-input prompt-passphrase" placeholder="${this.t("New Passphrase")}" autofocus>
          <input type="password" class="os-input prompt-confirm" placeholder="${this.t("Confirm Passphrase")}">
          <div class="error-message" style="display: none;"></div>
        </div>
        <div class="prompt-actions">
          <button class="os-btn os-btn-secondary btn-cancel">${this.t("Cancel")}</button>
          <button class="os-btn os-btn-primary btn-create">${this.t("Create")}</button>
        </div>
      `;
    }
    
    this.root.innerHTML = `
      <div class="os-keyring-prompt-card">
        <div class="os-keyring-prompt-header">
          <h3>${title}</h3>
        </div>
        <div class="os-keyring-prompt-body">
          ${body}
        </div>
      </div>
    `;

    // Bind event listeners
    if (promptType === "authorize") {
      this.root.querySelector(".btn-deny").addEventListener("click", () => this.submitResponse("deny", "once"));
      this.root.querySelector(".btn-allow-once").addEventListener("click", () => this.submitResponse("allow", "once"));
      this.root.querySelector(".btn-allow-always").addEventListener("click", () => this.submitResponse("allow", "always"));
    } else if (promptType === "unlock") {
      const input = this.root.querySelector(".prompt-passphrase");
      const btnUnlock = this.root.querySelector(".btn-unlock");
      const btnCancel = this.root.querySelector(".btn-cancel");
      
      input.focus();
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") btnUnlock.click();
      });
      
      btnCancel.addEventListener("click", () => this.submitResponse("deny", "once"));
      btnUnlock.addEventListener("click", () => {
        const passphrase = input.value;
        if (!passphrase) {
          this.showError("Passphrase cannot be empty");
          return;
        }
        this.submitResponse("unlock", "once", passphrase);
      });
    } else if (promptType === "create") {
      const input = this.root.querySelector(".prompt-passphrase");
      const confirm = this.root.querySelector(".prompt-confirm");
      const btnCreate = this.root.querySelector(".btn-create");
      const btnCancel = this.root.querySelector(".btn-cancel");
      
      input.focus();
      confirm.addEventListener("keydown", (e) => {
        if (e.key === "Enter") btnCreate.click();
      });
      
      btnCancel.addEventListener("click", () => this.submitResponse("deny", "once"));
      btnCreate.addEventListener("click", () => {
        const passphrase = input.value;
        const confirmPass = confirm.value;
        if (!passphrase) {
          this.showError("Passphrase cannot be empty");
          return;
        }
        if (passphrase !== confirmPass) {
          this.showError("Passphrases do not match");
          return;
        }
        this.submitResponse("create", "once", passphrase);
      });
    }
  }

  showError(msg) {
    const errDiv = this.root.querySelector(".error-message");
    if (errDiv) {
      errDiv.textContent = msg;
      errDiv.style.display = "block";
    }
  }

  async submitResponse(action, duration, passphrase = "") {
    if (!this.promptData) return;
    const { promptId } = this.promptData;
    try {
      const res = await this.rpc("KeyringRpc.respondToPrompt", {
        promptId,
        action: action === "deny" ? "deny" : "allow",
        duration,
        passphrase
      });
      this.log.info("submitResponse result:", res);
    } catch (e) {
      this.log.error("Failed to submit keyring response:", e);
    }
    window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
  }

  async render() {
    this.applyStyles();
    const root = this.el("section", "os-keyring-prompt-wrapper");
    this.root = root;
    return root;
  }
}

OsKeyringPrompt.styles = `
  .os-keyring-prompt-wrapper {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    background: transparent;
  }

  .os-keyring-prompt-card {
    width: 420px;
    background: color-mix(in srgb, var(--bs-body-bg) 75%, transparent) !important;
    backdrop-filter: blur(32px) saturate(140%);
    -webkit-backdrop-filter: blur(32px) saturate(140%);
    border: 1px solid color-mix(in srgb, var(--bs-border-color) 40%, transparent) !important;
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 50%, transparent);
    border-radius: var(--os-card-radius);
    overflow: hidden;
    color: var(--bs-body-color);
    animation: prompt-fade-in var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1);
  }

  @keyframes prompt-fade-in {
    from {
      opacity: 0;
      transform: scale(0.95) translateY(10px);
    }
    to {
      opacity: 1;
      transform: scale(1) translateY(0);
    }
  }

  .os-keyring-prompt-header {
    padding: 20px 24px 16px;
    border-bottom: 1px solid color-mix(in srgb, var(--bs-border-color) 20%, transparent);
  }

  .os-keyring-prompt-header h3 {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 600;
    letter-spacing: -0.015em;
  }

  .os-keyring-prompt-body {
    padding: 24px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
  }

  .prompt-icon {
    font-size: 2.5rem;
    margin-bottom: 8px;
  }

  .prompt-text {
    margin: 0;
    font-size: 0.95rem;
    line-height: 1.5;
    text-align: center;
    color: color-mix(in srgb, var(--bs-body-color) 85%, transparent);
  }

  .app-highlight {
    color: var(--bs-primary, #0d6efd);
  }

  .secret-highlight {
    font-style: normal;
    font-weight: 500;
    color: var(--bs-warning, #ffc107);
  }

  .prompt-input-group {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .os-input {
    width: 100%;
    padding: 10px 14px;
    background: color-mix(in srgb, var(--bs-body-bg) 40%, transparent);
    border: 1px solid color-mix(in srgb, var(--bs-border-color) 30%, transparent);
    border-radius: var(--os-field-radius);
    color: var(--bs-body-color);
    font-size: var(--os-field-size);
    outline: none;
    transition: border-color var(--os-motion-duration-base), box-shadow var(--os-motion-duration-base);
  }

  .os-input:focus {
    border-color: var(--bs-primary, #0d6efd);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--bs-primary, #0d6efd) 25%, transparent);
  }

  .error-message {
    font-size: 0.85rem;
    color: var(--bs-danger, #dc3545);
    text-align: start;
    padding-inline-start: 2px;
  }

  .prompt-actions {
    width: 100%;
    display: flex;
    justify-content: flex-end;
    gap: 12px;
    margin-top: 8px;
  }

  .os-btn {
    padding: 8px 16px;
    font-size: var(--os-button-size);
    font-weight: var(--os-button-weight);
    border-radius: var(--os-button-radius);
    border: none;
    cursor: pointer;
    transition: background-color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast);
  }

  .os-btn:active {
    transform: scale(0.97);
  }

  .os-btn-primary {
    background: var(--bs-primary, #0d6efd);
    color: var(--os-on-color);
  }

  .os-btn-primary:hover {
    background: color-mix(in srgb, var(--bs-primary, #0d6efd) 85%, var(--os-scrim-color));
  }

  .os-btn-secondary {
    background: color-mix(in srgb, var(--bs-body-color) 12%, transparent);
    color: var(--bs-body-color);
  }

  .os-btn-secondary:hover {
    background: color-mix(in srgb, var(--bs-body-color) 20%, transparent);
  }
`;
