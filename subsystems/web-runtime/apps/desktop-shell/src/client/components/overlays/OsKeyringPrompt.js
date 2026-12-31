import { KeyboardLayoutButton } from "@appmage/app-sdk/component";
import { OsUnifiedDialog } from "./OsUnifiedDialog.js";

/**
 * The keyring's questions: may this program use a saved item, unlock a database, set the passphrase
 * of a new one. It is the shared dialog (OsUnifiedDialog: its opaque card, dimmed page, buttons and
 * password field) with the keyring's own fields and answer.
 *
 * Keyring spec §7.5: the details come from any D-Bus client (labels, collection names, process
 * names), so they are shown as text (textContent), never markup, in this privileged overlay.
 */
export class OsKeyringPrompt extends OsUnifiedDialog {
  activate(request) {
    this.promptData = request?.props || null;
    this.answered = false;
    this.renderContent();
  }

  renderContent() {
    this._keyboardButton?.destroy();
    this._keyboardButton = null;
    if (!this.element || !this.promptData) return;
    const { promptType } = this.promptData;
    const details = this.promptData.details || {};
    const content = this.contentFor(promptType, details);
    if (!content) return;

    const card = this.el("article", "oud-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "okp-title");
    card.setAttribute("aria-describedby", "okp-description");
    card.tabIndex = -1;

    const origin = this.el("div", "oud-origin");
    origin.innerHTML = '<i class="bi bi-shield-check"></i><span></span>';
    origin.querySelector("span").textContent = this.t("AppMageOS system dialog");

    const icon = this.el("div", "oud-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = `<i class="bi bi-${promptType === "authorize" ? "shield-lock-fill" : "key-fill"}"></i>`;
    const copy = this.el("div", "oud-copy");
    // label-ok: our own headings, translated above
    const title = this.el("h2", "", content.title);
    title.id = "okp-title";
    const message = this.el("p", "oud-message", content.message);
    message.id = "okp-description";
    copy.append(title, message);

    this.fields = content.fields.map(label => {
      const { row, input } = this.passphraseField(label);
      copy.append(row);
      return input;
    });
    if (this.fields.length) {
      this.errorNode = this.el("p", "okp-error");
      this.errorNode.setAttribute("role", "alert");
      // A passphrase is typed with the active keyboard layout: it is shown, and can be changed, here.
      this._keyboardButton = new KeyboardLayoutButton({
        appClient: this.appClient,
        returnFocus: () => (this.fields.find(field => field === document.activeElement) || this.fields[0]).focus(),
      });
      const keyboard = this.el("div", "okp-keyboard");
      keyboard.append(this._keyboardButton.render());
      copy.append(this.errorNode, keyboard);
    }
    const main = this.el("div", "oud-main");
    main.append(icon, copy);

    // Access to a saved secret is the person's answer: the Assistant cannot press it (UiController).
    const actions = this.el("footer", "oud-actions");
    actions.setAttribute("data-human-only", "");
    for (const { id, label, primary, press } of content.actions) {
      const button = this.button(label, primary === true);
      button.dataset.action = id;
      button.addEventListener("click", press);
      actions.append(button);
    }
    card.append(origin, main, actions);
    card.addEventListener("keydown", event => this.onKey(event, card));
    this.element.replaceChildren(card);
    // Never on "Allow": Enter, meant for the window behind, must not give a secret away.
    (this.fields[0] || actions.querySelector('[data-action="cancel"]')).focus();
  }

  /** Whole sentences, so each language has its own word order. */
  contentFor(promptType, details) {
    const cancel = label => ({ id: "cancel", label, press: () => this.submitResponse("deny", "once") });
    if (promptType === "authorize") {
      const values = {
        app: details.callerName || this.t("An application"),
        item: details.itemLabel || this.t("Untitled item"),
        keyring: details.collection || "",
      };
      return {
        title: this.t("Allow access to a saved item?"),
        message: details.type === "write_secret"
          ? this.t("{app} wants to change “{item}” in the keyring {keyring}.", values)
          : this.t("{app} wants to read “{item}” in the keyring {keyring}.", values),
        fields: [],
        actions: [
          cancel(this.t("Deny")),
          { id: "allow-always", label: this.t("Always Allow"), press: () => this.submitResponse("allow", "always") },
          { id: "allow-once", label: this.t("Allow Once"), primary: true, press: () => this.submitResponse("allow", "once") },
        ],
      };
    }
    // The default keyring opens with its own key: there is no passphrase to ask for.
    if (promptType === "unlock" && details.opensWithoutPassphrase) return {
      title: this.t("Unlock keyring"),
      message: this.t("An application needs the keyring {keyring}. It opens without a passphrase.", { keyring: details.name || "" }),
      fields: [],
      actions: [cancel(this.t("Cancel")), { id: "confirm", label: this.t("Unlock"), primary: true, press: () => this.submitResponse("unlock", "once") }],
    };
    if (promptType === "unlock") return {
      title: this.t("Unlock keyring"),
      message: this.t("Enter the master passphrase of {keyring}.", { keyring: details.name || "" }),
      fields: [this.t("Passphrase")],
      actions: [cancel(this.t("Cancel")), { id: "confirm", label: this.t("Unlock"), primary: true, press: () => this.submitPassphrase("unlock") }],
    };
    if (promptType === "create") return {
      title: this.t("Set a master passphrase"),
      message: this.t("Choose the master passphrase of the new keyring {keyring}.", { keyring: details.label || "" }),
      fields: [this.t("New Passphrase"), this.t("Confirm Passphrase")],
      actions: [cancel(this.t("Cancel")), { id: "confirm", label: this.t("Create"), primary: true, press: () => this.submitPassphrase("create") }],
    };
    this.log.warn("Unknown keyring prompt", { promptType });
    return null;
  }

  passphraseField(label) {
    const row = this.el("div", "oud-input-wrap okp-field");
    const input = this.el("input", "oud-input");
    input.type = "password";
    input.autocomplete = "off";
    input.placeholder = label;
    input.setAttribute("aria-label", label);
    input.addEventListener("input", () => this.showError(""));
    row.append(input, this.passwordTools(input));
    return { row, input };
  }

  onKey(event, card) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.submitResponse("deny", "once");
    } else if (event.key === "Enter" && this.fields.includes(event.target)) {
      event.preventDefault();
      const next = this.fields[this.fields.indexOf(event.target) + 1];
      if (next) next.focus();
      else card.querySelector('[data-action="confirm"]').click();
    } else this.trapFocus(event, card);
  }

  submitPassphrase(action) {
    const [passphrase, again] = this.fields.map(field => field.value);
    if (!passphrase) return this.showError(this.t("Enter a passphrase."));
    if (again !== undefined && passphrase !== again) return this.showError(this.t("The passphrases don't match."));
    return this.submitResponse(action, "once", passphrase);
  }

  showError(message) {
    if (this.errorNode) this.errorNode.textContent = message;
  }

  async submitResponse(action, duration, passphrase = "") {
    if (!this.promptData || this.answered) return;
    this.answered = true;
    const { promptId } = this.promptData;
    try {
      await this.rpc("KeyringRpc.respondToPrompt", {
        promptId,
        action: ["allow", "unlock", "create"].includes(action) ? "allow" : "deny",
        duration,
        passphrase
      });
    } catch (error) {
      this.log.error("The keyring answer was not delivered", { error: error?.message });
    }
    window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
  }

  /** Closed: nothing typed stays in the page, and a program still waiting for the answer gets "no". */
  deactivate() {
    this._keyboardButton?.destroy();
    this._keyboardButton = null;
    const { promptId } = this.promptData || {};
    if (promptId && !this.answered) {
      this.rpc("KeyringRpc.respondToPrompt", { promptId, action: "deny", duration: "once", passphrase: "" })
        .catch(error => this.log.warn("The keyring prompt was closed without an answer", { error: error?.message }));
    }
    this.promptData = null;
    this.fields = [];
    this.errorNode = null;
    this.element?.replaceChildren();
  }

  async render() {
    this.applyStyles("OsKeyringPrompt-style", OsKeyringPrompt.ownStyles);
    return super.render();
  }

  /** On top of the shared dialog's style, which super.render() applies. */
  static ownStyles = `
    .okp-field { margin-block-start: 14px; }
    .oud-copy .okp-error { color: color-mix(in srgb, var(--bs-danger, #dc3545) 80%, var(--os-text-primary, var(--bs-body-color))); }
    .okp-error:empty { display: none; }
    .okp-keyboard { margin-block-start: 10px; }
  `;
}
