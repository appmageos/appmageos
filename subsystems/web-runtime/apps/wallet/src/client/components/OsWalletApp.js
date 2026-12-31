import { OsAppShellBase, command, state, escapeHtml } from "@appmage/app-sdk";
import { PASSWORD_LENGTHS, loginOrigin, randomPassword } from "@appmage/app-sdk/component";
import { WalletModel } from "../WalletModel.js";
import { credentialAddress, credentialPage } from "../CredentialAddress.js";
import { problemWords } from "../WalletWords.js";
import { WalletImportDialog } from "./WalletImportDialog.js";

const empty = { type: "object", additionalProperties: false };
const pathProp = { type: "string", maxLength: 512 };
const idProp = { type: "string", maxLength: 128 };


// Longer than the slowest contract command, so a settling command can never cause a dropped human action.
const HUMAN_COMMAND_WAIT_MS = 25_000;

export class OsWalletApp extends OsAppShellBase {
  readWalletState = state({
    id: "wallet.state",
    description: "Read registered keyring databases (name, path, lock state, unavailableHere when its key belongs to another computer), the selected one, credential counts when it is unlocked, whether reading it failed, the search length and whether a dialog is open. Never contains credential content.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.snapshot());

  readCredentials = state({
    id: "wallet.credentials",
    description: "List credential ids and labels of the selected, unlocked database (at most 100 per page, with whether a username and URL exist). Usernames, URLs and secrets are never returned.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 128 }, limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0, maximum: 100000 } }, additionalProperties: false },
    subscribe: notify => this.model.subscribe(notify)
  }, input => this.model.list(input));

  readApprovalRequest = state({
    id: "wallet.request",
    description: "Read the single pending or last human-approval request (unlock, create, compose, import, reveal, copy, open-url): status awaiting-human, completed, cancelled, failed or timed-out, whether its prompt is rendered, and the attempt count. confirming means the window reported success and the keyring service is being asked; completed is reported only after the service confirms. Never contains a passphrase or secret.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.requestSnapshot());

  requestUnlock = command({
    id: "wallet.database.unlock.request", risk: "local-write", paths: { path: "none" },
    description: "Open the unlock prompt for one registered, locked keyring. The USER types the passphrase in the window (the default keyring has none: they press Unlock); this command never accepts it. Verified only that the prompt is rendered and waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: { type: "object", properties: { path: pathProp }, required: ["path"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async () => ({ passed: this.model.renderedPrompt().unlock && this.model.request?.status === "awaiting-human", completion: "pending-human" })
  }, input => this.model.requestUnlock(input));

  requestCreate = command({
    id: "wallet.database.create.request", risk: "local-write", paths: { path: "none" },
    description: "Open the create-keyring dialog with the name and path prefilled. The USER types and confirms the passphrase in the window; this command never accepts it. Verified only that the dialog is rendered and waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 128 }, path: pathProp }, required: ["name", "path"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async () => ({ passed: this.model.renderedPrompt().create && this.model.request?.status === "awaiting-human", completion: "pending-human" })
  }, input => this.model.requestCreate(input));

  requestCompose = command({
    id: "wallet.credential.compose.request", risk: "local-write", destinations: { url: "none" },
    description: "Open the add-credential dialog (no id) or the edit dialog (existing id) in the selected, unlocked keyring with label, username and URL prefilled. The USER types the secret in the window, or with generate:true the window makes a strong one and the USER only saves; this command never accepts or returns it. With a web address, the Browser offers the login on that site. Verified only that the dialog is rendered and waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: { type: "object", properties: { id: idProp, label: { type: "string", maxLength: 128 }, username: { type: "string", maxLength: 256 }, url: { type: "string", maxLength: 512 }, generate: { type: "boolean" } }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async () => ({ passed: this.model.renderedPrompt().compose && this.model.request?.status === "awaiting-human", completion: "pending-human" })
  }, input => this.model.requestCompose(input));

  requestImport = command({
    id: "wallet.import.request", risk: "local-write", intents: ["import my passwords", "import passwords from another browser"],
    description: "Open the dialog that imports logins from another password manager or browser (its exported CSV file) into the selected, unlocked keyring. The USER chooses the file and confirms; you get only counts. Tell them to delete the file afterwards. Verified only that the dialog is waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async () => ({ passed: this.model.renderedPrompt().import && this.model.request?.status === "awaiting-human", completion: "pending-human" })
  }, () => this.model.requestImport());

  requestReveal = command({
    id: "wallet.credential.reveal.request", risk: "local-write",
    description: "Ask the user to approve showing one credential's password on screen. The user allows or denies in the window; the password is never returned to you. Verified only that the approval prompt is waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: { type: "object", properties: { id: idProp }, required: ["id"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async () => ({ passed: this.model.renderedPrompt().reveal && this.model.request?.status === "awaiting-human", completion: "pending-human" })
  }, input => this.model.requestApproval("reveal", input));

  requestCopy = command({
    id: "wallet.credential.copy.request", risk: "local-write",
    description: "Ask the user to approve copying one credential field (password by default, or username) to the clipboard. The user allows or denies in the window; the value is never returned to you. Verified only that the approval prompt is waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: { type: "object", properties: { id: idProp, field: { type: "string", enum: ["secret", "username"] } }, required: ["id"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async () => ({ passed: this.model.renderedPrompt().copy && this.model.request?.status === "awaiting-human", completion: "pending-human" })
  }, input => this.model.requestApproval("copy", input));

  requestOpenUrl = command({
    id: "wallet.credential.open-url.request", risk: "local-write",
    description: "Ask the user to approve opening one credential's web page (http or https only). The user allows or denies in the window; the address is never returned to you. Verified only that the approval prompt is waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: { type: "object", properties: { id: idProp }, required: ["id"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async () => ({ passed: this.model.renderedPrompt()["open-url"] && this.model.request?.status === "awaiting-human", completion: "pending-human" })
  }, input => this.model.requestApproval("open-url", input));

  selectDatabase = command({
    id: "wallet.database.select", risk: "local-write", paths: { path: "none" },
    description: "Select one registered keyring database by exact path. Verified against the rendered selection and the owning service's lock state.",
    inputSchema: { type: "object", properties: { path: pathProp }, required: ["path"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (input) => {
          const mine = (await this.readRegisteredDatabases()).find(item => item.path === input.path);
          return { passed: this.activeKeyring?.path === input.path && Boolean(mine) && (mine.locked === true) === (this.activeKeyring.locked === true), locked: mine?.locked === true };
        }
  }, input => this.model.selectDatabase(input));

  lockDatabase = command({
    id: "wallet.database.lock", risk: "local-write", paths: { path: "none" },
    description: "Lock an unlocked keyring database (the selected one when no path is given). Verified by the owning service reporting it locked. Unlocking needs the passphrase and is human-only.",
    inputSchema: { type: "object", properties: { path: pathProp }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => { const mine = (await this.readRegisteredDatabases()).find(item => item.path === result.path); return { passed: Boolean(mine) && mine.locked === true, locked: mine?.locked === true }; }
  }, input => this.model.lockDatabase(input));

  setSearch = command({
    id: "wallet.search.set", risk: "local-write",
    description: "Filter the selected, unlocked database's credentials by label or attribute text. Verified against the rendered match count.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 128 } }, required: ["query"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (input, result) => ({ passed: this.searchQuery === input.query && (this.filteredSecrets || []).length === result.matching, matching: result.matching })
  }, input => this.model.setSearch(input));

  deleteCredential = command({
    id: "wallet.credential.delete", risk: "destructive",
    description: "DESTRUCTIVE: delete one credential by exact id from the selected, unlocked database. Needs confirm:true after the user approves. Verified by re-querying the owning service: the id must be gone.",
    inputSchema: { type: "object", properties: { id: idProp, confirm: { type: "boolean" } }, required: ["id", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
          const response = await this.rpc("KeyringRpc.getSecrets", { path: result.path });
          return { passed: response?.success === true && !(response.items || []).some(item => item.id === result.id) };
        }
  }, input => this.model.deleteCredential(input));

  addDatabase = command({
    id: "wallet.database.add", risk: "local-write", paths: { path: "read" },
    description: "Register an existing keyring database file by name and path (no passphrase involved; the file stays where it is). Needs confirm:true. Verified by the owning service listing the path.",
    inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 128 }, path: pathProp, confirm: { type: "boolean" } }, required: ["name", "path", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => ({ passed: (await this.readRegisteredDatabases()).some(item => item.path === result.path) })
  }, input => this.model.addDatabase(input));

  removeDatabase = command({
    id: "wallet.database.remove", risk: "destructive", paths: { path: "none" },
    description: "DESTRUCTIVE to the configured list: remove a non-default keyring database reference by exact path (the file on disk is not deleted). Needs confirm:true. Verified by the owning service no longer listing it.",
    inputSchema: { type: "object", properties: { path: pathProp, confirm: { type: "boolean" } }, required: ["path", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => ({ passed: !(await this.readRegisteredDatabases()).some(item => item.path === result.path) })
  }, input => this.model.removeDatabase(input));

  async readRegisteredDatabases() { return (await this.rpc("KeyringRpc.getDatabases")) || []; }

  /** Whether the selected keyring is open: search, Lock and Add Credential apply only then. */
  keyringUnlocked() { return Boolean(this.activeKeyring) && this.activeKeyring.locked !== true; }

  /**
   * The selected keyring's name is the title, search is the centre, and the lock state and
   * Add Credential trail. Each item is a command above, except Locked: unlocking needs the person's
   * passphrase, so that item only moves focus to the passphrase field and is never a command.
   */
  titlebarSpec() {
    const unlocked = () => this.keyringUnlocked();
    const locked = () => this.activeKeyring?.locked === true;
    return {
      title: { text: () => (this.activeKeyring?.name ? { name: this.activeKeyring.name } : "Wallet") },
      center: { id: "wallet.search.set", kind: "search", command: "wallet.search.set", param: "query", placeholder: "Search passwords...", shortcut: "Ctrl+F",
        value: () => this.searchQuery, hidden: () => !unlocked() },
      trailing: [
        { id: "wallet.database.lock", kind: "button", command: "wallet.database.lock", icon: "unlock-fill", label: "Unlocked: Lock now", showLabel: true, priority: 91,
          hidden: () => !unlocked() },
        { id: "wallet.database.unlock", kind: "button", humanOnly: true, icon: "lock-fill", label: "Locked", showLabel: true, priority: 91,
          hidden: () => !locked(), onActivate: () => this.focusPassphrase() },
        { id: "wallet.credential.compose.request", kind: "button", command: "wallet.credential.compose.request", icon: "plus-lg", label: "Add Credential", showLabel: true, priority: 92,
          hidden: () => !unlocked() }
      ]
    };
  }

  /** The Locked item: it goes to the field the person types the passphrase in, or to Unlock. */
  focusPassphrase() { (this.mainEl?.querySelector?.(".unlock-passphrase") || this.mainEl?.querySelector?.(".btn-unlock-default"))?.focus?.(); }


  static styles = `${OsAppShellBase.styles}
    .osa-wallet-host {
      display: flex;
      flex-direction: row;
      inline-size: 100%;
      block-size: 100%;
      background: var(--bs-body-bg);
      font-family: var(--app-font-content, system-ui, sans-serif);
      overflow: hidden;
      position: relative;
    }

    /* Sidebar Styles */
    .osa-wallet-sidebar {
      flex: 0 0 var(--os-sidebar-width, 260px);
      min-width: 0;
      background: color-mix(in srgb, var(--bs-secondary-bg) 40%, transparent);
      border-inline-end: 1px solid var(--bs-border-color-translucent);
      display: flex;
      flex-direction: column;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
    }

    .osa-wallet-sidebar-header {
      padding: 16px;
      font-weight: 600;
      font-size: 0.95rem;
      border-block-end: 1px solid var(--bs-border-color-translucent);
      display: flex;
      justify-content: space-between;
      align-items: center;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: var(--bs-secondary-color);
    }

    .osa-wallet-db-list {
      flex: 1;
      overflow-y: auto;
      padding: 12px 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .osa-wallet-db-item {
      padding: 0 4px 0 0;
      border-radius: var(--os-radius-sm);
      display: flex;
      align-items: center;
      justify-content: space-between;
      transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
      color: var(--bs-body-color);
    }

    .osa-wallet-db-item:hover {
      background: color-mix(in srgb, var(--bs-secondary-bg) 80%, transparent);
    }

    .osa-wallet-db-item.active {
      background: var(--bs-primary);
      color: var(--os-on-color);
    }

    .osa-wallet-db-info {
      flex: 1;
      min-width: 0;
      padding: 10px 12px;
      border: none;
      border-radius: inherit;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: start;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 10px;
      overflow: hidden;
    }

    .osa-wallet-db-name {
      font-size: 0.92rem;
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .osa-wallet-sidebar-footer {
      padding: 12px;
      border-block-start: 1px solid var(--bs-border-color-translucent);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    /* Main Content Styles */
    .osa-wallet-main {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      position: relative;
    }

    .osa-wallet-content {
      flex: 1;
      overflow-y: auto;
      padding: 24px;
    }

    /* Locked database view */
    .osa-wallet-locked-view {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100%;
      gap: 16px;
      max-width: 320px;
      margin: 0 auto;
    }

    .osa-wallet-lock-icon {
      font-size: 3rem;
      color: var(--bs-secondary-color);
    }

    .osa-wallet-unlock-form {
      width: 100%;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .osa-wallet-host :is(button, summary, input):focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 2px; }
    .osa-wallet-db-item.active button:focus-visible { outline-color: var(--os-on-color); outline-offset: -4px; }
    .osa-wallet-db-item.active .btn-remove-db { color: inherit; }
    .osa-wallet-link { border: none; background: transparent; padding: 0; color: var(--bs-primary); cursor: pointer; text-align: start; max-width: 100%; }
    .osa-wallet-link:hover { text-decoration: underline; }
    .osa-wallet-check { display: flex; align-items: center; gap: 8px; }
    .osa-wallet-maker { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; font-size: 0.85rem; }
    .osa-wallet-hint { margin: 0; font-size: 0.8rem; color: var(--bs-secondary-color); }

    /* Credential Grid & Cards */
    .osa-wallet-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
      gap: 16px;
    }

    .osa-wallet-card {
      background: color-mix(in srgb, var(--bs-secondary-bg) 35%, transparent);
      border: 1px solid var(--bs-border-color-translucent);
      border-radius: var(--os-card-radius);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      position: relative;
      transition: transform var(--os-motion-duration-base), box-shadow var(--os-motion-duration-base), border-color var(--os-motion-duration-base);
    }

    .osa-wallet-card:hover {
      transform: translateY(-2px);
      box-shadow: 0 8px 24px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
      border-color: color-mix(in srgb, var(--bs-primary) 30%, var(--bs-border-color-translucent));
    }

    .osa-wallet-card-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
    }

    .osa-wallet-card-title {
      font-size: 1.05rem;
      font-weight: 600;
      color: var(--bs-body-color);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .osa-wallet-card-actions {
      display: flex;
      gap: 6px;
    }

    .osa-wallet-card-btn {
      background: transparent;
      border: none;
      color: var(--bs-secondary-color);
      cursor: pointer;
      padding: 4px;
      border-radius: var(--os-button-radius);
      transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
    }

    .osa-wallet-card-btn:hover {
      background: color-mix(in srgb, var(--bs-secondary-color) 15%, transparent);
      color: var(--bs-body-color);
    }

    .osa-wallet-card-fields {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .osa-wallet-field {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .osa-wallet-label {
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: uppercase;
      color: var(--bs-secondary-color);
      letter-spacing: 0.5px;
    }

    .osa-wallet-value-wrapper {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .osa-wallet-value {
      font-size: 0.88rem;
      color: var(--bs-body-color);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-family: var(--bs-font-monospace);
    }

    .osa-wallet-value.masked {
      letter-spacing: 2px;
    }

    .osa-wallet-copy-btn {
      background: transparent;
      border: none;
      color: var(--bs-secondary-color);
      cursor: pointer;
      padding: 2px 4px;
      font-size: var(--os-button-size);
      border-radius: var(--os-button-radius);
    }

    .osa-wallet-copy-btn:hover {
      color: var(--bs-primary);
    }

    /* Modal dialogs */
    .osa-wallet-dialog-overlay {
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: color-mix(in srgb, var(--os-scrim-color) 50%, transparent);
      backdrop-filter: blur(8px);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 100;
    }

    .osa-wallet-dialog {
      width: min(440px, calc(100vw - 16px));
      /* Opaque in every theme, like the shared dialog: the list behind never shows through the text. */
      background: linear-gradient(var(--bs-body-bg), var(--bs-body-bg)), Canvas;
      border: 1px solid var(--bs-border-color);
      border-radius: var(--os-radius-md);
      box-shadow: 0 16px 48px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
      display: flex;
      flex-direction: column;
      max-height: calc(100% - 16px);
      overflow: hidden;
    }

    .osa-wallet-dialog-header {
      padding: 16px 20px;
      font-weight: 600;
      border-bottom: 1px solid var(--bs-border-color-translucent);
    }

    .osa-wallet-dialog-body {
      overflow-y: auto;
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .osa-wallet-dialog-footer {
      padding: 12px 20px;
      border-top: 1px solid var(--bs-border-color-translucent);
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 10px;
    }

    .form-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .form-control {
      width: 100%;
      padding: 8px 12px;
      background: color-mix(in srgb, var(--bs-body-bg) 60%, transparent);
      border: 1px solid var(--bs-border-color-translucent);
      border-radius: var(--os-radius-sm);
      color: var(--bs-body-color);
      outline: none;
    }

    .form-control:focus {
      border-color: var(--bs-primary);
    }

    .empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 48px;
      color: var(--bs-secondary-color);
      gap: 12px;
      text-align: center;
    }

    .empty-state-icon {
      font-size: 2.5rem;
    }

    /* Standard Utilities */
    .os-btn {
      padding: 8px 16px;
      font-size: 0.9rem;
      font-weight: 500;
      border-radius: var(--os-radius-sm);
      border: none;
      cursor: pointer;
      transition: background-color var(--os-motion-duration-fast);
    }

    .os-btn-primary {
      background: var(--bs-primary);
      color: var(--os-on-color);
    }

    .os-btn-primary:hover {
      background: color-mix(in srgb, var(--bs-primary) 85%, var(--os-scrim-color));
    }

    .os-btn-secondary {
      background: color-mix(in srgb, var(--bs-secondary-color) 12%, transparent);
      color: var(--bs-body-color);
    }

    .os-btn-secondary:hover {
      background: color-mix(in srgb, var(--bs-secondary-color) 20%, transparent);
    }

    .os-btn-danger {
      background: var(--bs-danger, #dc3545);
      color: var(--os-on-color);
    }

    .os-btn-danger:hover {
      background: color-mix(in srgb, var(--bs-danger, #dc3545) 85%, var(--os-scrim-color));
    }
  `;

  // The title bar's lock items keep their tones. Locked is the safe, calm state (success
  // token); unlocked is the exposed one and draws attention (warning token). Shared theme tokens only.
  // Text stays the body colour on an 18% tint (above 10:1 in light and dark); the border mixes the
  // token with the body colour so it stays above 3:1 on white. The icon and words carry the state
  // too, never the colour alone.
  static LOCK_STATE_STYLES = `
    [data-tb-item="wallet.database.lock"] > .oas-tb-item, [data-tb-item="wallet.database.unlock"] > .oas-tb-item { border: 1.5px solid transparent; font-weight: 600; }
    [data-tb-item="wallet.database.unlock"] > .oas-tb-item { background: color-mix(in srgb, var(--os-success) 18%, var(--bs-body-bg)); color: var(--bs-body-color); border-color: color-mix(in srgb, var(--os-success) 55%, var(--bs-body-color)); }
    [data-tb-item="wallet.database.unlock"] > .oas-tb-item:hover { background: color-mix(in srgb, var(--os-success) 28%, var(--bs-body-bg)); }
    [data-tb-item="wallet.database.lock"] > .oas-tb-item { background: color-mix(in srgb, var(--os-warning) 18%, var(--bs-body-bg)); color: var(--bs-body-color); border-color: color-mix(in srgb, var(--os-warning) 55%, var(--bs-body-color)); }
    [data-tb-item="wallet.database.lock"] > .oas-tb-item:hover { background: color-mix(in srgb, var(--os-warning) 28%, var(--bs-body-bg)); }
  `;

  static SECRET_VISIBLE_MS = 30_000; // A shown password hides itself, a copied one leaves the clipboard
  static REVEAL_GRACE_MS = 120_000; // after the person's own login password, this window may show/copy for 2 minutes

  constructor(config) {
    super({ appId: "org.appmage.Wallet", title: "Wallet", tabsEnabled: false, titlebar: (app) => app.titlebarSpec(), ...config });
    this.keyrings = [];
    this.activeKeyring = null; // Keyring object { name, path, isDefault, locked }
    this.secrets = [];
    this.filteredSecrets = [];
    this.searchQuery = "";
    this.showCreateDialog = false;
    this.showAddDialog = false;
    this.showExportDialog = false;
    this.importDialog = null; // the open import: WalletImportDialog
    this.loadFailure = ""; // "keyrings" or "entries" while they could not be read
    this.showSecretDialog = false;
    this.editingSecret = null; // Item object being edited/added
    this.revealedSecrets = new Set(); // Set of secret item IDs currently visible
    this.revealedValues = new Map(); // id -> value, only while shown; the listing never carries values
    this.revealGrant = null; // { grant, expiresAt }: this window's show/copy grace after the person's own login password
    this.reauthPrompt = null; // the open own-password prompt: { purpose, label, error, resolve }
    // The server binds a grant to this connection and this window id; the generation moves on every
    // lock, keyring change and close, so a reveal still in flight across one is dropped.
    this.revealWindowId = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    this.secretsGeneration = 0;
    // Placeholder until initialize() resolves the actual current user's
    // home -- never hardcode the built-in live-mode "appmage" account here.
    this.keyringDir = null;

    this.model = new WalletModel({ app: this, isLive: () => !this.destroyed });
    this.applyStyles("OsWalletApp-style", this.constructor.styles + OsWalletApp.LOCK_STATE_STYLES);
  }

  async initialize() {
    this.createShell();

    try {
      const dirs = await this.rpc("FileManagerRpc.getUserDirectories", {});
      this.keyringDir = `${dirs.home}/.config/appmage/keyring`;
    } catch {
      this.keyringDir = "~/.config/appmage/keyring";
    }

    const host = this.el("div", "osa-wallet-host");
    this.workspaceHost.appendChild(host);

    // Left Sidebar
    this.sidebarEl = this.el("div", "osa-wallet-sidebar");
    this.sidebarEl.setAttribute("data-os-adaptive", "sidebar"); // A drawer on a phone
    host.appendChild(this.sidebarEl);

    // Right Main Pane
    this.mainEl = this.el("div", "osa-wallet-main");
    host.appendChild(this.mainEl);

    // Modal wrapper
    this.modalContainer = this.el("div", "osa-wallet-modal-container");
    host.appendChild(this.modalContainer);

    // Listen to changes in keyrings
    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) this.bindKeyringEvents(socket);

    // Initial load
    await this.loadDatabases();
    await this.takeRevealRequest();

    await super.initialize();
  }

  /**
   * Run a contract command for a human action. Human actions are serialized in arrival order: the contract runs one command at a
   * time, so a click that lands while another command is settling waits its turn instead of being dropped. A failure is shown in an
   * error dialog and returns null, never thrown into the DOM handler.
   */
  runCommand(id, input = {}) {
    const turn = (this._humanQueue || Promise.resolve()).then(() => this.runCommandNow(id, input));
    this._humanQueue = turn.catch(() => null);
    return turn;
  }

  async runCommandNow(id, input) {
    const deadline = Date.now() + HUMAN_COMMAND_WAIT_MS;
    for (;;) {
      if (this.destroyed) return null;
      try { return (await this.applicationContract.execute(id, input)).result; }
      catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        this.log.warn("Wallet command failed", { commandId: id, code: error.code, message: error.message });
        await this.alertDialog(this.t(error.message), { title: this.t("Wallet"), severity: "error", icon: "error" }).catch(() => {});
        return null;
      }
    }
  }

  async loadDatabases() {
    try {
      const keyrings = await this.rpc("KeyringRpc.getDatabases");
      if (!Array.isArray(keyrings)) throw new Error("No keyring list");
      this.keyrings = keyrings;
      this.loadFailure = "";

      // Keep active selection or select default
      if (this.activeKeyring) {
        const found = this.keyrings.find(k => k.path === this.activeKeyring.path);
        this.activeKeyring = found || this.keyrings[0] || null;
      } else {
        this.activeKeyring = this.keyrings.find(k => k.isDefault) || this.keyrings[0] || null;
      }

      this.renderSidebar();
      await this.loadActiveSecrets();
    } catch (e) {
      this.log.error("Failed to load databases:", e);
      // Not "no keyring": what is saved is still there, it only could not be read.
      this.loadFailure = "keyrings";
      this.secrets = [];
      this.filteredSecrets = [];
      this.renderSidebar();
      this.renderMain();
    }
  }

  async loadActiveSecrets() {
    this.secretsGeneration = (this.secretsGeneration || 0) + 1;   // anything in flight for the old view is stale
    if (this.reauthPrompt && (this.activeKeyring?.locked || this.activeKeyring?.path !== this._secretsPath)) this.cancelReauth();
    this._secretsPath = this.activeKeyring?.path || null;
    this.loadFailure = "";
    this.revealedSecrets.clear();
    this.revealedValues.clear();
    this.syncRevealState();
    if (!this.activeKeyring) {
      this.secrets = [];
      this.filteredSecrets = [];
      this.renderMain();
      return;
    }

    if (this.activeKeyring.locked) {
      this.secrets = [];
      this.filteredSecrets = [];
      this.renderMain();
      return;
    }

    try {
      const res = await this.rpc("KeyringRpc.getSecrets", { path: this.activeKeyring.path });
      if (res.success) {
        this.secrets = res.items || [];
        this.filterSecrets();
        if (this.pendingReveal) queueMicrotask(() => this.offerPendingReveal());
      } else {
        this.secrets = [];
        this.filteredSecrets = [];
        if (res.code === "LOCKED") this.activeKeyring.locked = true;   // locked since the list was read
        else this.loadFailure = "entries";
      }
      this.renderMain();
    } catch (e) {
      this.log.error("Failed to load secrets:", e);
      this.secrets = [];
      this.filteredSecrets = [];
      this.loadFailure = "entries";
      this.renderMain();
    }
  }

  /** Reading failed: said as such, with a way to try again. Never "no credentials found". */
  renderLoadFailure() {
    const view = this.el("div", "empty-state");
    view.setAttribute("role", "alert");
    view.innerHTML = `
      <div class="empty-state-icon" aria-hidden="true">⚠️</div>
      <h3>${this.t(this.loadFailure === "keyrings" ? "Your keyrings could not be read" : "The saved passwords could not be read")}</h3>
      <p>${this.t("Nothing was deleted. Try again.")}</p>
      <button class="os-btn os-btn-primary btn-load-again">${this.t("Try again")}</button>
    `;
    view.querySelector(".btn-load-again").addEventListener("click", () => this.loadDatabases());
    this.mainEl.appendChild(view);
  }

  filterSecrets() {
    const q = this.searchQuery.toLowerCase().trim();
    if (!q) {
      this.filteredSecrets = [...this.secrets];
    } else {
      this.filteredSecrets = this.secrets.filter(item => 
        item.label.toLowerCase().includes(q) ||
        (item.attributes && Object.values(item.attributes).some(v => v.toLowerCase().includes(q)))
      );
    }
  }

  renderSidebar() {
    this.sidebarEl.innerHTML = `
      <div class="osa-wallet-sidebar-header">
        <span>${this.t("Databases")}</span>
      </div>
      <div class="osa-wallet-db-list"></div>
      <div class="osa-wallet-sidebar-footer">
        <button class="os-btn os-btn-primary btn-create-db-trigger"><span aria-hidden="true">+</span> ${this.t("Create Keyring")}</button>
        <button class="os-btn os-btn-secondary btn-add-db-trigger"><span aria-hidden="true">📂</span> ${this.t("Open Keyring")}</button>
        <button class="os-btn os-btn-secondary btn-import-trigger" ${this.activeKeyring && !this.activeKeyring.locked ? "" : "disabled"}><span aria-hidden="true">📥</span> ${this.t("Import passwords")}</button>
        <button class="os-btn os-btn-secondary btn-export-db-trigger" data-human-only ${this.activeKeyring && !this.activeKeyring.locked && !this.activeKeyring.unavailableHere ? "" : "disabled"}><span aria-hidden="true">📤</span> ${this.t("Export Keyring")}</button>
      </div>
    `;

    const listEl = this.sidebarEl.querySelector(".osa-wallet-db-list");
    this.keyrings.forEach(kr => {
      const isActive = this.activeKeyring && this.activeKeyring.path === kr.path;
      const itemEl = this.el("div", `osa-wallet-db-item ${isActive ? "active" : ""}`);
      
      const lockIcon = kr.locked ? "🔒" : "🔓";
      
      itemEl.innerHTML = `
        <button type="button" class="osa-wallet-db-info" data-os-adaptive-open aria-current="${isActive ? "true" : "false"}">
          <span class="osa-wallet-db-lock" role="img" aria-label="${this.t(kr.locked ? "Locked" : "Unlocked")}">${lockIcon}</span>
          <span class="osa-wallet-db-name" title="${escapeHtml(kr.path)}" data-i18n-skip>${escapeHtml(kr.name)}</span>
        </button>
        ${!kr.isDefault ? `<button class="osa-wallet-card-btn btn-remove-db" title="${this.t("Remove database reference")}" aria-label="${this.t("Remove database reference")}"><span aria-hidden="true">✕</span></button>` : ""}
      `;

      itemEl.addEventListener("click", async (e) => {
        if (e.target.closest?.(".btn-remove-db")) {
          e.stopPropagation();
          if (await this.confirmDialog(this.t("Remove database {name} from the configured list? The file on disk will not be deleted.",{name:kr.name}),{title:this.t("Remove keyring")})) {
            await this.runCommand("wallet.database.remove", { path: kr.path, confirm: true });   // the dialog above is the human confirmation
          }
          return;
        }

        const byKey = e.detail === 0;
        await this.runCommand("wallet.database.select", { path: kr.path });
        // The list was drawn again: the keyboard stays on the keyring that was chosen.
        if (byKey) this.sidebarEl.querySelector('.osa-wallet-db-info[aria-current="true"]')?.focus?.();
      });

      listEl.appendChild(itemEl);
    });

    this.sidebarEl.querySelector(".btn-create-db-trigger").addEventListener("click", () => {
      this.showCreateDialog = true;
      this.renderModals();
    });

    this.sidebarEl.querySelector(".btn-add-db-trigger").addEventListener("click", () => {
      this.showAddDialog = true;
      this.renderModals();
    });

    this.sidebarEl.querySelector(".btn-import-trigger").addEventListener("click", () => this.openImport());

    this.sidebarEl.querySelector(".btn-export-db-trigger").addEventListener("click", () => {
      if (!this.activeKeyring || this.activeKeyring.locked) return;
      this.showExportDialog = true;
      this.renderModals();
    });
  }

  openImport() {
    if (!this.activeKeyring || this.activeKeyring.locked) return;
    this.importDialog = new WalletImportDialog(this);
    this.renderModals();
  }

  // The default keyring's key is sealed for this installation, so a backup restored on
  // another computer (or after a reinstall) cannot open it. Exporting writes a copy locked with a
  // passphrase the person chooses; Open Keyring opens it anywhere. Human-only, after the person's
  // own login password (the same grant as showing a password).
  renderExportDialog() {
    const keyring = this.activeKeyring;
    const dialog = this.el("div", "osa-wallet-dialog-overlay");
    dialog.setAttribute("data-human-only", "");
    const stamp = new Date().toISOString().slice(0, 10);
    dialog.innerHTML = `
      <div class="osa-wallet-dialog" role="dialog" aria-modal="true" aria-label="${this.t("Export Keyring")}">
        <div class="osa-wallet-dialog-header">${this.t("Export Keyring")}</div>
        <div class="osa-wallet-dialog-body">
          <p class="text-muted small">${this.t("Saved passwords restore from a backup only on this installation. To use them on another computer or after reinstalling, export them to a file locked with a passphrase, keep the file and passphrase safe, and open it there with Open Keyring.")}</p>
          <div class="form-group">
            <label class="osa-wallet-label">${this.t("File Path")}</label>
            <div style="display: flex; gap: 8px;">
              <input type="text" class="form-control export-path" aria-label="${this.t("File Path")}" value="~/Documents/${escapeHtml(String(keyring?.name || "keyring").replace(/[^\w.-]+/gu, "-"))}-${stamp}.keyring.json" style="flex: 1;">
              <button class="os-btn os-btn-secondary btn-browse-path" style="padding: 0 12px;">${this.t("Browse")}</button>
            </div>
          </div>
          <div class="form-group">
            <label class="osa-wallet-label">${this.t("Passphrase (at least 12 characters)")}</label>
            <input type="password" class="form-control export-passphrase" autocomplete="new-password" aria-label="${this.t("Passphrase (at least 12 characters)")}">
          </div>
          <div class="form-group">
            <label class="osa-wallet-label">${this.t("Repeat passphrase")}</label>
            <input type="password" class="form-control export-passphrase-again" autocomplete="new-password" aria-label="${this.t("Repeat passphrase")}">
          </div>
          <div class="error-message dialog-error" style="display:none;"></div>
        </div>
        <div class="osa-wallet-dialog-footer">
          <button class="os-btn os-btn-secondary btn-close-dialog">${this.t("Cancel")}</button>
          <button class="os-btn os-btn-primary btn-save-dialog" data-human-only>${this.t("Export")}</button>
        </div>
      </div>
    `;
    const errDiv = dialog.querySelector(".dialog-error");
    const fail = (text) => { errDiv.textContent = text; errDiv.style.display = "block"; };
    dialog.querySelector(".btn-browse-path").addEventListener("click", async () => {
      const chosen = await this.showFileSelector("save-file", [".json"]);
      if (chosen) dialog.querySelector(".export-path").value = chosen;
    });
    dialog.querySelector(".btn-close-dialog").addEventListener("click", () => {
      this.showExportDialog = false;
      this.renderModals();
    });
    dialog.querySelector(".btn-save-dialog").addEventListener("click", async () => {
      errDiv.style.display = "none";
      const destination = dialog.querySelector(".export-path").value.trim();
      const passphrase = dialog.querySelector(".export-passphrase").value;
      if (!destination) return fail(this.t("All fields are required"));
      if (passphrase.length < 12) return fail(this.t("The passphrase needs at least 12 characters."));
      if (passphrase !== dialog.querySelector(".export-passphrase-again").value) return fail(this.t("The passphrases don't match."));
      const path = keyring.path;
      this.showExportDialog = false;
      const grant = this.liveRevealGrant() || await this.requireOwnPassword("export", { label: keyring.name });
      if (!grant || this.destroyed || this.activeKeyring?.path !== path) return;
      const result = await this.rpc("KeyringRpc.exportDatabase", { path, destination, passphrase, grant, windowId: this.revealWindowId }).catch(() => null);
      const messages = {
        EXISTS: this.t("A file with that name already exists. Choose another name."),
        OUTSIDE_HOME: this.t("Choose a place in your home folder."),
        LOCKED: this.t("Unlock the keyring first."),
        REAUTH_REQUIRED: this.t("Your login password is needed again. Try once more."),
      };
      if (result?.ok) {
        const said = this.t("Exported {count} saved items to {path}. Keep the passphrase: without it the file cannot be opened.", { count: result.count, path: result.path });
        await this.alertDialog(result.notConfirmed ? `${said} ${this.t("The file is there, but the disk did not confirm it. Check it before you remove the disk.")}` : said, { title: this.t("Export Keyring") }).catch(() => {});
      } else {
        await this.alertDialog(messages[result?.code] || this.t("The keyring could not be exported."), { title: this.t("Export Keyring"), severity: "error", icon: "error" }).catch(() => {});
      }
    });
    this.modalContainer.appendChild(dialog);
    queueMicrotask(() => dialog.querySelector(".export-passphrase")?.focus?.());
  }

  // The default keyring's key is sealed for one computer. A home restored
  // onto another computer (or a reinstall) cannot open it: say so and offer a
  // new keyring or another keyring file. Nothing is deleted.
  renderUnavailableHere() {
    const contentEl = this.el("div", "osa-wallet-content");
    contentEl.innerHTML = `
      <div class="osa-wallet-locked-view osa-wallet-unavailable-view" role="status">
        <div class="osa-wallet-lock-icon" aria-hidden="true">🔐</div>
        <h3>${this.t("This keyring can't be opened on this computer")}</h3>
        <p class="text-muted small">${this.t("Its key was sealed on another computer or before this system was reinstalled. The saved passwords are kept in a file beside it and open again on the original computer.")}</p>
        <div class="osa-wallet-unlock-form">
          <button class="os-btn os-btn-primary btn-reset-unavailable" data-human-only>${this.t("Start a new keyring")}</button>
          <button class="os-btn os-btn-secondary btn-open-other">${this.t("Open Keyring")}</button>
        </div>
      </div>
    `;
    contentEl.querySelector(".btn-open-other").addEventListener("click", () => {
      this.showAddDialog = true;
      this.renderModals();
    });
    contentEl.querySelector(".btn-reset-unavailable").addEventListener("click", async () => {
      const ok = await this.confirmDialog(
        this.t("Start a new, empty keyring here? The keyring that can't be opened is kept beside it, not deleted."),
        { title: this.t("Start a new keyring") });
      if (!ok) return;
      const result = await this.rpc("KeyringRpc.resetUnavailableDefault", {});
      if (!result?.success) {
        await this.alertDialog(this.t("A new keyring could not be started."), { title: this.t("Wallet"), severity: "error", icon: "error" }).catch(() => {});
      }
      await this.loadDatabases();
    });
    this.mainEl.appendChild(contentEl);
  }

  renderMain() {
    this.mainEl.innerHTML = "";

    if (this.loadFailure) {
      this.titlebar?.sync();
      this.renderLoadFailure();
      return;
    }

    if (!this.activeKeyring) {
      this.mainEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">🛡️</div>
          <h3>${this.t("No database configured")}</h3>
          <p>${this.t("Create or open a keyring database to start saving credentials.")}</p>
        </div>
      `;
      this.titlebar?.sync();
      return;
    }

    // The keyring name, search, lock state and Add Credential are in the title bar.
    this.titlebar?.sync();

    if (this.activeKeyring.unavailableHere) {
      this.renderUnavailableHere();
      return;
    }

    if (this.activeKeyring.locked && this.activeKeyring.opensWithoutPassphrase) {
      this.renderLockedDefault();
    } else if (this.activeKeyring.locked) {
      // Locked view (password prompt)
      const contentEl = this.el("div", "osa-wallet-content");
      contentEl.innerHTML = `
        <div class="osa-wallet-locked-view">
          <div class="osa-wallet-lock-icon">🔒</div>
          <h3>${this.t("Database is Locked")}</h3>
          <p class="text-muted small">${this.t("Enter master passphrase to decrypt and access passwords.")}</p>
          <div class="osa-wallet-unlock-form">
            <input type="password" class="os-input unlock-passphrase" placeholder="${this.t("Master Passphrase")}" aria-label="${this.t("Master Passphrase")}" autofocus>
            <div class="unlock-error error-message" style="display:none;"></div>
            <button class="os-btn os-btn-primary btn-unlock-db">${this.t("Unlock Database")}</button>
          </div>
        </div>
      `;

      const input = contentEl.querySelector(".unlock-passphrase");
      const btnUnlock = contentEl.querySelector(".btn-unlock-db");

      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") btnUnlock.click();
      });

      btnUnlock.addEventListener("click", async () => {
        const passphrase = input.value;
        const errDiv = contentEl.querySelector(".unlock-error");
        errDiv.style.display = "none";
        
        const request = this.model?.request || null;
        const res = await this.rpc("KeyringRpc.unlockDatabase", {
          path: this.activeKeyring.path,
          passphrase
        }).catch(() => null);

        if (res?.success) {
          this.model?.finishRequest("unlock", "completed", "", request);
          await this.loadDatabases();
        } else {
          const words = problemWords(res?.code, "The keyring could not be unlocked. Try again.");
          this.model?.noteAttempt("unlock", words, request);
          errDiv.textContent = this.t(words);
          errDiv.style.display = "block";
        }
      });

      this.mainEl.appendChild(contentEl);
      // Only something on the page takes the focus; an open dialog keeps it.
      if (!this.modalContainer?.querySelector?.(".osa-wallet-dialog-overlay")) input.focus();
    } else {
      // Unlocked dashboard view
      const contentEl = this.el("div", "osa-wallet-content");
      this.gridEl = this.el("div", "osa-wallet-grid");
      contentEl.appendChild(this.gridEl);
      this.mainEl.appendChild(contentEl);

      this.renderSecretsGrid();
    }
  }

  /** The default keyring opens with its own key, kept sealed on this computer: no passphrase exists to ask for. */
  renderLockedDefault() {
    const contentEl = this.el("div", "osa-wallet-content");
    contentEl.innerHTML = `
      <div class="osa-wallet-locked-view">
        <div class="osa-wallet-lock-icon" aria-hidden="true">🔒</div>
        <h3>${this.t("Database is Locked")}</h3>
        <p class="text-muted small">${this.t("Your saved passwords are safe. This keyring has no passphrase: it opens with a key kept on this computer.")}</p>
        <div class="osa-wallet-unlock-form">
          <div class="unlock-error error-message" role="alert" style="display:none;"></div>
          <button class="os-btn os-btn-primary btn-unlock-default" data-human-only>${this.t("Unlock")}</button>
        </div>
      </div>
    `;
    const button = contentEl.querySelector(".btn-unlock-default"), error = contentEl.querySelector(".unlock-error");
    button.addEventListener("click", async () => {
      button.disabled = true;
      error.style.display = "none";
      const request = this.model?.request || null;
      const result = await this.rpc("KeyringRpc.unlockDatabase", { path: this.activeKeyring.path }).catch(() => null);
      button.disabled = false;
      if (result?.success) {
        this.model?.finishRequest("unlock", "completed", "", request);
        await this.loadDatabases();
        return;
      }
      const words = problemWords(result?.code, "The keyring could not be unlocked. Try again.");
      this.model?.noteAttempt("unlock", words, request);
      error.textContent = this.t(words);
      error.style.display = "block";
    });
    this.mainEl.appendChild(contentEl);
  }

  /** Keyring events: a lock/unlock anywhere re-renders this window; the server ending grants hides shown values. */
  bindKeyringEvents(socket) {
    this._onKeyringsChanged = () => this.loadDatabases();
    socket.on("keyrings-changed", this._onKeyringsChanged);
    // The Assistant asked to show the person a secret (secret_show).
    this._onRevealRequested = () => this.takeRevealRequest();
    socket.on("keyring:reveal-requested", this._onRevealRequested);
    // A keyring or session lock ended every show/copy grace on the server.
    this._onRevealGrantsEnded = (event) => this.onRevealGrantsEnded(event);
    socket.on("keyring:reveal-grants-ended", this._onRevealGrantsEnded);
  }

  async openAssistantUse(item, index, event) {
    if (!event?.isTrusted || this.activeKeyring?.locked || !this.secrets.includes(item)) return;
    const use = item.assistantUses?.[index];
    if (!use?.threadId || use.origin !== item.attributes?.origin) return;
    await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Agent", threadId: use.threadId });
  }

  assistantHistory(item) {
    const uses = Array.isArray(item.assistantUses) ? item.assistantUses.slice(0, 20) : [];
    if (!uses.length) return "";
    const outcomes = { filled: this.t("Filled"), generated: this.t("Saved"), failed: this.t("Failed"), denied: this.t("Declined"), cancelled: this.t("Cancelled") };
    return `<details><summary>${escapeHtml(this.t("Used by the Assistant"))}</summary>
      ${uses.map((use, index) => {
        if (!use?.threadId || use.origin !== item.attributes?.origin || !Object.hasOwn(outcomes, use.outcome)) return "";
        const time = new Date(use.time).toLocaleString();
        return `<button type="button" class="osa-wallet-card-btn" data-use="${index}">
          <bdi>${escapeHtml(use.origin)}</bdi> · ${escapeHtml(time)} · ${escapeHtml(outcomes[use.outcome])}</button>`;
      }).join("")}</details>`;
  }

  renderSecretsGrid() {
    this.gridEl.innerHTML = "";

    if (this.filteredSecrets.length === 0) {
      // Render inside the grid: replacing the parent's markup orphaned gridEl, so cards never came back after a no-match search.
      this.gridEl.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <div class="empty-state-icon">🔑</div>
          <h3>${this.t("No credentials found")}</h3>
          <p>${this.t("Search didn't return any matches, or the database is currently empty.")}</p>
        </div>
      `;
      return;
    }

    this.filteredSecrets.forEach(item => {
      const card = this.el("div", "osa-wallet-card");
      const isRevealed = this.revealedSecrets.has(item.id);
      
      const username = item.attributes.username || item.attributes.user || "";
      const url = credentialAddress(item.attributes);

      card.innerHTML = `
        <div class="osa-wallet-card-header">
          <span class="osa-wallet-card-title" title="${escapeHtml(item.label)}">${escapeHtml(item.label)}</span>
          <div class="osa-wallet-card-actions">
            <button class="osa-wallet-card-btn btn-edit-secret" title="${this.t("Edit")}" aria-label="${this.t("Edit")} ${escapeHtml(item.label || "")}"><span aria-hidden="true">✏️</span></button>
            <button class="osa-wallet-card-btn btn-delete-secret" title="${this.t("Delete")}" aria-label="${this.t("Delete")} ${escapeHtml(item.label || "")}"><span aria-hidden="true">🗑️</span></button>
          </div>
        </div>
        <div class="osa-wallet-card-fields">
          ${username ? `
            <div class="osa-wallet-field">
              <span class="osa-wallet-label">${this.t("Username")}</span>
              <div class="osa-wallet-value-wrapper">
                <span class="osa-wallet-value" data-i18n-skip>${escapeHtml(username)}</span>
                <button class="osa-wallet-copy-btn btn-copy-username" title="${this.t("Copy username")}" aria-label="${this.t("Copy username")}"><span aria-hidden="true">📋</span></button>
              </div>
            </div>
          ` : ""}
          <div class="osa-wallet-field">
            <span class="osa-wallet-label">${this.t("Password")}</span>
            <div class="osa-wallet-value-wrapper">
              <span class="osa-wallet-value ${isRevealed ? "" : "masked"}">${isRevealed ? escapeHtml(this.revealedValues.get(item.id) ?? "") : "••••••••"}</span>
              <div style="display:flex; gap:4px;">
                <button class="osa-wallet-copy-btn btn-toggle-secret" aria-pressed="${isRevealed}" title="${this.t(isRevealed ? "Hide password" : "Show password")}" aria-label="${this.t(isRevealed ? "Hide password" : "Show password")}"><span aria-hidden="true">${isRevealed ? "👁️" : "🙈"}</span></button>
                <button class="osa-wallet-copy-btn btn-copy-secret" title="${this.t("Copy password")}" aria-label="${this.t("Copy password")}"><span aria-hidden="true">📋</span></button>
              </div>
            </div>
          </div>
          ${url ? `
            <div class="osa-wallet-field">
              <span class="osa-wallet-label">${this.t("URL / Context")}</span>
              <div class="osa-wallet-value-wrapper">
                <button type="button" class="osa-wallet-value osa-wallet-link" title="${this.t("Open Link")}">${escapeHtml(url)}</button>
              </div>
            </div>
          ` : ""}
          ${this.assistantHistory(item)}
        </div>
      `;
      if (item.assistantUses?.length) card.addEventListener("click", event => {
        const button = event.target.closest?.("button[data-use]");
        if (button) this.openAssistantUse(item, Number(button.dataset.use), event)
          .catch(() => this.log.warn("Could not open Assistant conversation"));
      });

      // Copy username
      const btnCopyUser = card.querySelector(".btn-copy-username");
      if (btnCopyUser) {
        btnCopyUser.addEventListener("click", () => {
          this.copyCredentialField(item, "username").then(() => {
            btnCopyUser.textContent = "✓";
            setTimeout(() => btnCopyUser.textContent = "📋", 1500);
          }).catch(error => {
            this.log.warn("Copy failed", { message: error.message });
            return this.alertDialog(this.t("The username could not be copied."), { title: this.t("Wallet"), severity: "error", icon: "error" });
          }).catch(() => {});
        });
      }

      // Copy password
      card.querySelector(".btn-copy-secret").addEventListener("click", () => {
        const btn = card.querySelector(".btn-copy-secret");
        this.copyCredentialField(item, "secret").then(copied => {
          if (!copied) return;
          btn.textContent = "✓";
          setTimeout(() => btn.textContent = "📋", 1500);
        }).catch(error => this.log.warn("Copy failed", { message: error.message }));
      });

      // Toggle reveal password
      card.querySelector(".btn-toggle-secret").addEventListener("click", () => {
        this.toggleReveal(item.id);
      });

      // Open Link
      const urlValue = card.querySelector(".osa-wallet-link");
      if (urlValue && url) {
        urlValue.addEventListener("click", () => this.openCredentialUrl(item));
      }

      // Edit secret
      card.querySelector(".btn-edit-secret").addEventListener("click", () => {
        this.editingSecret = JSON.parse(JSON.stringify(item));
        this.showSecretDialog = true;
        this.renderModals();
      });

      // Delete secret
      card.querySelector(".btn-delete-secret").addEventListener("click", async () => {
        if (await this.destructiveDialog(this.t("Are you sure you want to delete credential {label}?",{label:item.label}),{title:this.t("Delete credential"),labels:{primary:this.t("Delete"),secondary:this.t("Cancel")}})) {
          await this.runCommand("wallet.credential.delete", { id: item.id, confirm: true });   // the dialog above is the human confirmation
        }
      });

      this.gridEl.appendChild(card);
    });
  }

  /**
   * Shared by the card buttons and by an approved request: write one field to the clipboard.
   * A password first needs the person's own login password (or this window's grace); returns false
   * when they cancel or nothing could be read.
   */
  async copyCredentialField(item, field) {
    let value;
    if (field === "username") value = item.attributes?.username || item.attributes?.user || "";
    else {
      value = await this.fetchSecretValue(item, "copy");
      if (value === null) return false;
    }
    // A password goes on the clipboard only marked secret (x-kde-passwordManagerHint), so clipboard
    // history never stores it. If that write fails it is not copied at all (never a plain copy);
    // the person is told. A username is an ordinary copy.
    if (field === "username") await navigator.clipboard.writeText(value);
    else if (value) {
      const marked = await this.rpc("ClipboardRpc.write", { text: value, secret: true }).then((r) => r?.ok === true).catch(() => false);
      if (!marked) {
        this.log.warn("Secret clipboard write failed; the password was not copied");
        this.tellSecretProblem("The password could not be copied safely, so it was not copied.");
        return false;
      }
    }
    // A copied password leaves the clipboard again after a short while, unless
    // something else was copied over it meanwhile.
    if (field !== "username" && value) {
      clearTimeout(this._clipboardClearTimer);
      this._clipboardClearTimer = setTimeout(async () => {
        const now = await globalThis.navigator?.clipboard?.readText?.().catch(() => null);
        if (now === null || now === value) await globalThis.navigator?.clipboard?.writeText?.("").catch(() => {});
      }, OsWalletApp.SECRET_VISIBLE_MS);
    }
    return true;
  }

  /** Show or hide one password. Showing asks for the login password first; resolves true when shown. */
  toggleReveal(id, show) {
    const visible = show === undefined ? !this.revealedSecrets.has(id) : show;
    if (!visible) {
      this.revealedSecrets.delete(id);
      this.revealedValues.delete(id);
      this.syncRevealState();
      this.renderSecretsGrid();
      return Promise.resolve(false);
    }
    return this.showSecret(id);
  }

  async showSecret(id) {
    const item = (this.secrets || []).find(entry => entry.id === id);
    if (!item) return false;
    const value = await this.fetchSecretValue(item, "reveal");
    if (value === null || this.destroyed) return false;
    this.revealedValues.set(id, value);
    this.revealedSecrets.add(id);
    this.syncRevealState(id);
    this.renderSecretsGrid();
    return true;
  }

  // ---- The person's own login password before a saved password is shown or copied ---------------
  // Like a browser's password manager, even with the keyring unlocked. The keyring service checks it
  // (the lock screen's check) and gives this window a grant for 2 minutes, so several fields can be
  // copied without retyping. The grant ends on a keyring lock, a session lock or when this window
  // closes. The prompt is human-only: the Assistant and UI automation can't type into it.

  liveRevealGrant() {
    return this.revealGrant && Date.now() < this.revealGrant.expiresAt ? this.revealGrant.grant : null;
  }

  /** The value of one saved password, from the keyring service; null when the person cancels. */
  async fetchSecretValue(item, purpose) {
    this.secretProblem = "";
    const active = this.activeKeyring;
    if (!active || active.locked || this.destroyed) return null;
    const generation = this.secretsGeneration;
    const path = active.path;
    // Revalidated after every await: a lock, a close or another keyring makes the result stale.
    const stale = () => {
      const is = this.destroyed || this.secretsGeneration !== generation || this.activeKeyring?.path !== path || this.activeKeyring?.locked === true;
      if (is) this.secretProblem = "The keyring was locked or changed before the password was read";   // for a waiting request; the window shows the lock itself
      return is;
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const grant = this.liveRevealGrant() || await this.requireOwnPassword(purpose, item);
      if (stale() || !grant) return null;
      const response = await this.rpc("KeyringRpc.revealSecret", { path, itemId: item.id, grant, windowId: this.revealWindowId }).catch(() => null);
      if (stale()) return null;
      if (response?.ok) return String(response.secret ?? "");
      if (response?.code !== "REAUTH_REQUIRED") {
        this.log.warn("Saved password could not be read", { code: response?.code || "RPC_FAILED" });
        this.tellSecretProblem(problemWords(response?.code, "The password could not be read. Try again."));
        return null;
      }
      this.clearRevealGrant("expired", { hide: false, tellServer: false });   // the server's grace ran out first: ask again
    }
    this.tellSecretProblem("The password could not be read. Try again.");
    return null;
  }

  /** Why a password was neither shown nor copied: kept for a waiting request, which ends now, and told to the person, who closes the message when they like. */
  tellSecretProblem(words) {
    this.secretProblem = words;
    void this.alertDialog(this.t(words), { title: this.t("Wallet"), severity: "error", icon: "error" }).catch(() => {});
  }

  /** Opens the own-password prompt; resolves with a grant, or null when the person cancels. */
  requireOwnPassword(purpose, item) {
    if (this.reauthPrompt) this.cancelReauth();
    return new Promise(resolve => {
      this.reauthPrompt = { purpose, label: String(item?.label || ""), error: "", resolve };
      this.renderModals();
    });
  }

  /** The prompt's Continue: the password goes only to the keyring service and is never kept or logged. */
  async submitReauth(password) {
    const prompt = this.reauthPrompt;
    if (!prompt) return false;
    if (!password) {
      prompt.error = this.t("Type your login password.");
      this.renderModals();
      return false;
    }
    const response = await this.rpc("KeyringRpc.confirmOwnPassword", { password, windowId: this.revealWindowId }).catch(() => null);
    if (this.reauthPrompt !== prompt) return false;
    if (!response?.ok || !response.grant) {
      prompt.error = response?.code === "TOO_MANY_ATTEMPTS" ? this.t("Too many attempts. Wait a few minutes, then try again.")
        : response?.code === "PASSWORD_WRONG" ? this.t("That password isn't right.") : this.t("The password couldn't be checked. Try again.");
      this.renderModals();
      return false;
    }
    this.setRevealGrant(response);
    this.reauthPrompt = null;
    this.renderModals();
    prompt.resolve(response.grant);
    return true;
  }

  cancelReauth() {
    const prompt = this.reauthPrompt;
    if (!prompt) return;
    this.reauthPrompt = null;
    this.renderModals();
    prompt.resolve(null);
  }

  setRevealGrant({ grant, graceMs }) {
    this.clearRevealGrant("replaced", { hide: false });
    const grace = Math.min(Number(graceMs) || OsWalletApp.REVEAL_GRACE_MS, OsWalletApp.REVEAL_GRACE_MS);
    this.revealGrant = { grant, expiresAt: Date.now() + grace };   // the local clock; the server enforces its own
  }

  /** Ends this window's grace; by default also hides every shown value. */
  clearRevealGrant(reason, { hide = true, tellServer = true } = {}) {
    const held = this.revealGrant;
    this.revealGrant = null;
    if (held && tellServer) this.rpc("KeyringRpc.endRevealGrant", { grant: held.grant }).catch(() => {});
    if (hide) this.secretsGeneration = (this.secretsGeneration || 0) + 1;
    if (hide && (this.revealedSecrets.size || this.revealedValues.size)) {
      this.revealedSecrets.clear();
      this.revealedValues.clear();
      this.syncRevealState();
      if (!this.destroyed) this.renderSecretsGrid();
    }
    if (held) this.log.debug?.("Show/copy grace ended", { reason });
  }

  /** The keyring service ended every grant (keyring or session lock). */
  onRevealGrantsEnded(event = {}) {
    this.cancelReauth();   // a prompt still open belongs to the time before the lock
    this.clearRevealGrant(String(event?.reason || "ended").slice(0, 40), { tellServer: false });
  }

  /**
   * A shown secret hides itself after SECRET_VISIBLE_MS, and while any is shown the OS
   * is told, so the Assistant's screenshots and text recognition refuse until it is hidden.
   */
  syncRevealState(shownId = null) {
    this._revealTimers ||= new Map();
    if (shownId) {
      clearTimeout(this._revealTimers.get(shownId));
      this._revealTimers.set(shownId, setTimeout(() => { if (this.revealedSecrets.has(shownId)) this.toggleReveal(shownId, false); }, OsWalletApp.SECRET_VISIBLE_MS));
    }
    for (const [id, timer] of this._revealTimers) if (!this.revealedSecrets.has(id)) { clearTimeout(timer); this._revealTimers.delete(id); }
    const open = !this.destroyed && this.revealedSecrets.size > 0;
    if (open || this._reportedOnScreen) {
      this._reportedOnScreen = open;
      this.rpc("KeyringRpc.reportSecretOnScreen", { open, source: "wallet" }).catch(error => this.log.warn("Could not report a shown secret", { message: error.message }));
    }
    if (open) { // re-assert while shown (the server's mark expires by itself)
      clearTimeout(this._onScreenRefresh);
      this._onScreenRefresh = setTimeout(() => this.syncRevealState(), 20_000);
    }
  }

  /** Take the Assistant's request to show one secret, and open it in this window. */
  async takeRevealRequest() {
    const response = await this.rpc("KeyringRpc.takeRevealRequest", {}).catch(() => null);
    if (!response?.request) return;
    this.pendingReveal = response.request;
    const keyring = (this.keyrings || []).find(k => k.name === response.request.keyring || k.path === response.request.keyring);
    if (keyring && keyring.path !== this.activeKeyring?.path) {
      this.activeKeyring = keyring;
      this.renderSidebar();
      await this.loadActiveSecrets();
    } else this.offerPendingReveal();
  }

  /** Shows the entry and asks the person to approve the reveal; a locked keyring asks to unlock first. */
  offerPendingReveal() {
    const request = this.pendingReveal;
    if (!request || this.activeKeyring?.locked) return;
    this.pendingReveal = null;
    const item = (this.secrets || []).find(entry => entry.label === request.name);
    if (!item) return;
    this.searchQuery = item.label;
    this.titlebar?.sync();   // the title bar's search shows the entry's label
    this.filterSecrets();
    this.renderSecretsGrid();
    this.approvalPrompt = { kind: "reveal", id: item.id, field: "secret", label: item.label, path: this.activeKeyring.path };
    this.renderModals();
  }

  /** Only http(s) pages open; a bare host gets https://. Returns false when the credential has no safe web address. */
  openCredentialUrl(item) {
    const page = credentialPage(item.attributes);
    if (!page) return false;
    window.open(page.href, "_blank");
    return true;
  }

  /** The in-window confirmation for an agent request that would expose a stored secret or open a page. */
  approveRequestedAction(approved) {
    const prompt = this.approvalPrompt;
    if (!prompt) return;
    this.approvalPrompt = null;
    this.renderModals();
    const domain = this.model, request = domain?.request || null;   // a late end below belongs to this request only
    if (!approved) { domain?.finishRequest(prompt.kind, "cancelled", "The user declined"); return; }
    (async () => {
      // The approval covers exactly the credential the user was shown, in the keyring it was shown for: no silent retarget.
      const active = this.activeKeyring;
      if (!active || active.path !== prompt.path || active.locked) throw new Error("The keyring changed or was locked while the prompt was open; nothing was done");
      const item = (this.secrets || []).find(entry => entry.id === prompt.id);
      if (!item) throw new Error("The credential is no longer available");
      // Showing or copying a password still asks for the person's own login password here.
      if (prompt.kind === "reveal") {
        if (await this.toggleReveal(item.id, true) === false) return this.endUnshown(prompt.kind, request);
      } else if (prompt.kind === "copy") {
        if (await this.copyCredentialField(item, prompt.field) === false) return this.endUnshown(prompt.kind, request);
      } else if (!this.openCredentialUrl(item)) throw new Error("The credential has no safe web address");
      domain?.markPerformed(prompt.kind, request);
      domain?.finishRequest(prompt.kind, "completed", "", request);
    })().catch(error => domain?.finishRequest(prompt.kind, "failed", error.message, request));
  }

  /** A password that was allowed but not shown or copied: a failure when something went wrong, else the person's No. */
  endUnshown(kind, request) {
    if (this.secretProblem) this.model?.finishRequest(kind, "failed", this.secretProblem, request);
    else this.model?.finishRequest(kind, "cancelled", "The user did not confirm with their login password", request);
  }

  /** Close any request-opened prompt (used when a human-approval request times out). */
  dismissHumanPrompt() {
    this.approvalPrompt = null;
    if (["reveal", "copy"].includes(this.model?.request?.kind)) this.cancelReauth(); // allowed, then left at the login password
    this.showCreateDialog = false;
    this.createPrefill = null;
    this.showSecretDialog = false;
    this.editingSecret = null;
    if (this.importDialog?.step === "choose" && !this.importDialog.busy) this.importDialog = null; // past that, the person is at it
    this.renderModals();
  }

  renderModals() {
    const before = globalThis.document?.activeElement;
    const wasOpen = Boolean(this._dialogOpener);
    this.drawModals();
    this.armDialog(this.modalContainer.querySelector(".osa-wallet-dialog-overlay"), { before, wasOpen });
  }

  /**
   * Every dialog of this window with the keyboard: the focus starts in it and stays in it, Enter in a
   * field presses its main button, Escape its Cancel, and closing returns to where the person was.
   */
  armDialog(overlay, { before, wasOpen } = {}) {
    if (!overlay) {
      const opener = this._dialogOpener;
      this._dialogOpener = null;
      if (opener?.isConnected) opener.focus?.();
      return;
    }
    if (!wasOpen) this._dialogOpener = before || null;
    // Each of these dialogs asks the person: the Assistant opens them, and never types, presses or sends them.
    overlay.setAttribute("data-human-only", "");
    const card = overlay.querySelector(".osa-wallet-dialog");
    card?.setAttribute("role", "dialog");
    card?.setAttribute("aria-modal", "true");
    if (!card?.getAttribute("aria-label")) card?.setAttribute("aria-label", card.querySelector(".osa-wallet-dialog-header")?.textContent || "");
    overlay.addEventListener("keydown", event => this.onDialogKey(event, overlay));
    // Never on Allow: Enter, meant for the window behind, must not give a password away.
    (overlay.querySelector("input:not([type=checkbox])") || overlay.querySelector(".btn-deny, .btn-close-dialog"))?.focus?.();
  }

  onDialogKey(event, overlay) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      overlay.querySelector(".btn-deny, .btn-close-dialog")?.click();
    } else if (event.key === "Enter" && event.target?.matches?.("input:not([type=checkbox], .reauth-password)")) {
      event.preventDefault();
      overlay.querySelector(".btn-save-dialog")?.click();
    } else if (event.key === "Tab") {
      const stops = [...overlay.querySelectorAll("button, input, select")].filter(item => !item.disabled);
      const at = stops.indexOf(event.target), last = stops.length - 1;
      if (event.shiftKey ? at > 0 : at >= 0 && at < last) return;
      event.preventDefault();
      stops[event.shiftKey ? last : 0]?.focus();
    }
  }

  /**
   * What an edit that keeps the password does with it, said before Save: the address may have been
   * filled in for the person, and it decides which site gets the password.
   */
  siteChange(dialog) {
    const id = this.editingSecret?.id, entry = (this.secrets || []).find(item => item.id === id), stored = entry?.attributes;
    if (!id || !stored || !this.activeKeyring?.isDefault || dialog.querySelector(".sec-secret").value) return "";
    const typed = dialog.querySelector(".sec-url").value.trim();
    // Another program's item keeps its attributes while the address is untouched; any other entry is linked to its address by every save.
    if (entry.contentType && typed === credentialAddress(stored)) return "";
    const before = stored.origin || "", after = loginOrigin(typed);
    if (before === after) return "";
    if (!after) return this.t("This password will no longer be offered on {old}.", { old: before });
    return before ? this.t("This password will be offered on {new} instead of {old}.", { new: after, old: before })
      : this.t("This password will be offered on {new}.", { new: after });
  }

  drawModals() {
    this.modalContainer.innerHTML = "";

    if (this.reauthPrompt) {
      const prompt = this.reauthPrompt;
      const dialog = this.el("div", "osa-wallet-dialog-overlay osa-wallet-reauth");
      dialog.setAttribute("data-human-only", ""); // the person's own login password: never typed by the Assistant or UI automation
      const ask = prompt.purpose === "export"
        ? this.t("To export the keyring {label}, type your login password.", { label: escapeHtml(prompt.label) })
        : prompt.purpose === "copy"
        ? this.t("To copy the password for {label}, type your login password.", { label: escapeHtml(prompt.label) })
        : this.t("To show the password for {label}, type your login password.", { label: escapeHtml(prompt.label) });
      dialog.innerHTML = `
        <div class="osa-wallet-dialog" role="dialog" aria-modal="true" aria-label="${this.t("Confirm it's you")}">
          <div class="osa-wallet-dialog-header">${this.t("Confirm it's you")}</div>
          <div class="osa-wallet-dialog-body">
            <p>${ask}</p>
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Login password")}</label>
              <input type="password" class="form-control reauth-password" autocomplete="current-password" aria-label="${this.t("Login password")}">
            </div>
            <p class="osa-wallet-label">${this.t("You won't be asked again for 2 minutes in this window.")}</p>
            <div class="error-message dialog-error" style="display:${prompt.error ? "block" : "none"};">${escapeHtml(prompt.error)}</div>
          </div>
          <div class="osa-wallet-dialog-footer">
            <button class="os-btn os-btn-secondary btn-close-dialog">${this.t("Cancel")}</button>
            <button class="os-btn os-btn-primary btn-reauth-continue">${this.t("Continue")}</button>
          </div>
        </div>
      `;
      const input = dialog.querySelector(".reauth-password");
      const submit = () => {
        const password = input?.value || "";
        if (input) input.value = "";
        this.submitReauth(password).catch(() => {});
      };
      dialog.querySelector(".btn-close-dialog")?.addEventListener("click", () => this.cancelReauth());
      dialog.querySelector(".btn-reauth-continue")?.addEventListener("click", submit);
      input?.addEventListener("keydown", (event) => { if (event.key === "Enter") submit(); });
      this.modalContainer.appendChild(dialog);
      queueMicrotask(() => input?.focus?.());
    } else if (this.importDialog) {
      this.modalContainer.appendChild(this.importDialog.render());
    } else if (this.showExportDialog && this.activeKeyring && !this.activeKeyring.locked) {
      this.renderExportDialog();
    } else if (this.showCreateDialog) {
      const dialog = this.el("div", "osa-wallet-dialog-overlay");
      dialog.innerHTML = `
        <div class="osa-wallet-dialog">
          <div class="osa-wallet-dialog-header">${this.t("Create Keyring Database")}</div>
          <div class="osa-wallet-dialog-body">
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Database Name")}</label>
              <input type="text" class="form-control db-name" aria-label="${this.t("Database Name")}" placeholder="${this.t("Personal Secrets")}">
            </div>
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("File Path")}</label>
              <div style="display: flex; gap: 8px;">
                <input type="text" class="form-control db-path" aria-label="${this.t("File Path")}" placeholder="~/.config/appmage/keyring/personal.db" style="flex: 1;">
                <button class="os-btn os-btn-secondary btn-browse-path" style="padding: 0 12px;">${this.t("Browse")}</button>
              </div>
            </div>
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Master Passphrase")}</label>
              <input type="password" class="form-control db-passphrase" aria-label="${this.t("Master Passphrase")}" placeholder="${this.t("Password")}">
            </div>
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Confirm Passphrase")}</label>
              <input type="password" class="form-control db-confirm" aria-label="${this.t("Confirm Passphrase")}" placeholder="${this.t("Password")}">
            </div>
            <div class="error-message dialog-error" style="display:none;"></div>
          </div>
          <div class="osa-wallet-dialog-footer">
            <button class="os-btn os-btn-secondary btn-close-dialog">${this.t("Cancel")}</button>
            <button class="os-btn os-btn-primary btn-save-dialog">${this.t("Create Database")}</button>
          </div>
        </div>
      `;

      const inputName = dialog.querySelector(".db-name");
      const inputPath = dialog.querySelector(".db-path");
      if (this.createPrefill) {   // set by a request command; values are assigned, never interpolated into markup
        inputName.value = this.createPrefill.name;
        inputPath.value = this.createPrefill.path;
      }
      
      // Auto fill path as user types name
      inputName.addEventListener("input", (e) => {
        const val = e.target.value.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (val) {
          inputPath.value = `${this.keyringDir}/${val}.db`;
        }
      });

      dialog.querySelector(".btn-browse-path").addEventListener("click", async () => {
        const p = await this.showFileSelector("save-file", [".db", ".json"]);
        if (p) {
          inputPath.value = p;
        }
      });

      dialog.querySelector(".btn-close-dialog").addEventListener("click", () => {
        this.showCreateDialog = false;
        this.createPrefill = null;
        this.model?.finishRequest("create", "cancelled", "The user cancelled the dialog");
        this.renderModals();
      });

      dialog.querySelector(".btn-save-dialog").addEventListener("click", async () => {
        const name = inputName.value;
        const dbPath = inputPath.value;
        const passphrase = dialog.querySelector(".db-passphrase").value;
        const confirm = dialog.querySelector(".db-confirm").value;
        const errDiv = dialog.querySelector(".dialog-error");

        errDiv.style.display = "none";

        if (!name || !dbPath || !passphrase) {
          this.model?.noteAttempt("create", "All fields are required");
          errDiv.textContent = this.t("All fields are required");
          errDiv.style.display = "block";
          return;
        }

        if (passphrase !== confirm) {
          this.model?.noteAttempt("create", "Passphrases do not match");
          errDiv.textContent = this.t("Passphrases do not match");
          errDiv.style.display = "block";
          return;
        }

        const request = this.model?.request || null;
        const res = await this.rpc("KeyringRpc.createDatabase", { name, path: dbPath, passphrase }).catch(() => null);
        if (res?.success) {
          if ((this.model?.request || null) === request) { // else the open dialog belongs to a newer request
            this.showCreateDialog = false;
            this.createPrefill = null;
          }
          this.model?.finishRequest("create", "completed", "", request);
          await this.loadDatabases();
          this.renderModals();
        } else {
          const words = problemWords(res?.code, "The keyring could not be created.");
          this.model?.noteAttempt("create", words, request);
          errDiv.textContent = this.t(words);
          errDiv.style.display = "block";
        }
      });

      this.modalContainer.appendChild(dialog);
    } else if (this.showAddDialog) {
      const dialog = this.el("div", "osa-wallet-dialog-overlay");
      dialog.innerHTML = `
        <div class="osa-wallet-dialog">
          <div class="osa-wallet-dialog-header">${this.t("Open Existing Keyring")}</div>
          <div class="osa-wallet-dialog-body">
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Keyring Label")}</label>
              <input type="text" class="form-control db-name" aria-label="${this.t("Keyring Label")}" placeholder="${this.t("Work Secrets")}">
            </div>
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Database File Path")}</label>
              <div style="display: flex; gap: 8px;">
                <input type="text" class="form-control db-path" aria-label="${this.t("Database File Path")}" placeholder="~/Documents/work.db" style="flex: 1;">
                <button class="os-btn os-btn-secondary btn-browse-path" style="padding: 0 12px;">${this.t("Browse")}</button>
              </div>
            </div>
            <div class="error-message dialog-error" style="display:none;"></div>
          </div>
          <div class="osa-wallet-dialog-footer">
            <button class="os-btn os-btn-secondary btn-close-dialog">${this.t("Cancel")}</button>
            <button class="os-btn os-btn-primary btn-save-dialog">${this.t("Open")}</button>
          </div>
        </div>
      `;

      dialog.querySelector(".btn-browse-path").addEventListener("click", async () => {
        const p = await this.showFileSelector("open-file", [".db", ".json"]);
        if (p) {
          dialog.querySelector(".db-path").value = p;
        }
      });

      dialog.querySelector(".btn-close-dialog").addEventListener("click", () => {
        this.showAddDialog = false;
        this.renderModals();
      });

      dialog.querySelector(".btn-save-dialog").addEventListener("click", async () => {
        const name = dialog.querySelector(".db-name").value;
        const dbPath = dialog.querySelector(".db-path").value;
        const errDiv = dialog.querySelector(".dialog-error");

        errDiv.style.display = "none";

        if (!name || !dbPath) {
          errDiv.textContent = this.t("All fields are required");
          errDiv.style.display = "block";
          return;
        }

        try {
          await this.applicationContract.execute("wallet.database.add", { name, path: dbPath, confirm: true });   // pressing Open is the confirmation
          this.showAddDialog = false;
          this.renderModals();
        } catch (error) {
          errDiv.textContent = this.t(error.message || "The keyring could not be added.");
          errDiv.style.display = "block";
        }
      });

      this.modalContainer.appendChild(dialog);
    } else if (this.showSecretDialog && this.editingSecret) {
      const isEdit = !!this.editingSecret.id;
      const dialog = this.el("div", "osa-wallet-dialog-overlay");
      
      const username = this.editingSecret.attributes.username || this.editingSecret.attributes.user || "";
      const url = credentialAddress(this.editingSecret.attributes);

      dialog.innerHTML = `
        <div class="osa-wallet-dialog">
          <div class="osa-wallet-dialog-header">${isEdit ? this.t("Edit Credential") : this.t("Add Credential")}</div>
          <div class="osa-wallet-dialog-body">
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Title / Label")}</label>
              <input type="text" class="form-control sec-label" aria-label="${this.t("Title / Label")}" placeholder="${this.t("Google Account")}" value="${escapeHtml(this.editingSecret.label)}">
            </div>
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Username / Identifier")}</label>
              <input type="text" class="form-control sec-username" aria-label="${this.t("Username / Identifier")}" placeholder="user@gmail.com" value="${escapeHtml(username)}">
            </div>
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("Password")}</label>
              <input type="password" class="form-control sec-secret" aria-label="${this.t("Password")}" placeholder="${isEdit ? this.t("Leave empty to keep the current password") : this.t("Password")}" autocomplete="new-password">
              <div class="osa-wallet-maker">
                <button type="button" class="os-btn os-btn-secondary btn-make-password">${this.t("Make a password")}</button>
                <label>${this.t("Length")} <select class="make-length" aria-label="${this.t("Length")}">${PASSWORD_LENGTHS.map(length => `<option value="${escapeHtml(length)}" ${length === 20 ? "selected" : ""}>${escapeHtml(length)}</option>`).join("")}</select></label>
                <label class="osa-wallet-check"><input type="checkbox" class="make-symbols" checked> ${this.t("With symbols")}</label>
              </div>
              <p class="osa-wallet-hint made-password" role="status"></p>
            </div>
            <div class="form-group">
              <label class="osa-wallet-label">${this.t("URL / Website")}</label>
              <input type="text" class="form-control sec-url" aria-label="${this.t("URL / Website")}" placeholder="google.com" data-i18n-placeholder="google.com" value="${escapeHtml(url)}">
              <p class="osa-wallet-hint">${this.t(this.activeKeyring?.isDefault ? "Use the address of the page where you sign in: the Browser offers the login there." : "The Browser only offers logins from the default keyring.")}</p>
              <p class="osa-wallet-hint site-change" role="status"></p>
            </div>
            <div class="error-message dialog-error" style="display:none;"></div>
          </div>
          <div class="osa-wallet-dialog-footer">
            <button class="os-btn os-btn-secondary btn-close-dialog">${this.t("Cancel")}</button>
            <button class="os-btn os-btn-primary btn-save-dialog">${this.t("Save")}</button>
          </div>
        </div>
      `;

      dialog.querySelector(".btn-close-dialog").addEventListener("click", () => {
        this.showSecretDialog = false;
        this.editingSecret = null;
        this.model?.finishRequest("compose", "cancelled", "The user cancelled the dialog");
        this.renderModals();
      });

      dialog.querySelector(".btn-save-dialog").addEventListener("click", async () => {
        const label = dialog.querySelector(".sec-label").value;
        const userVal = dialog.querySelector(".sec-username").value;
        const secret = dialog.querySelector(".sec-secret").value;
        const urlVal = dialog.querySelector(".sec-url").value;
        const errDiv = dialog.querySelector(".dialog-error");

        errDiv.style.display = "none";

        // Editing never loads the stored password into the form: an empty field keeps it.
        if (!label || (!secret && !isEdit)) {
          this.model?.noteAttempt("compose", "Title and Password are required");
          errDiv.textContent = this.t("Title and Password are required");
          errDiv.style.display = "block";
          return;
        }

        // Build item
        const attributes = { ...(this.editingSecret.attributes || {}) };
        if (userVal) {
          attributes.username = userVal;
        } else {
          delete attributes.username;
        }
        // The service links the entry to the site of its address, or unlinks it when it is empty.
        if (urlVal.trim() !== url) {
          delete attributes.website;
          attributes.url = urlVal.trim();
        }

        const itemToSave = {
          id: this.editingSecret.id,
          label,
          secret,
          attributes,
          created: this.editingSecret.created
        };

        const request = this.model?.request || null;
        const res = await this.rpc("KeyringRpc.saveSecret", {
          path: this.activeKeyring.path,
          item: itemToSave,
          ...(isEdit && !secret ? { keepSecret: true } : {})
        }).catch(() => null);

        if (res?.success) {
          if ((this.model?.request || null) === request) { // else the open dialog belongs to a newer request
            this.showSecretDialog = false;
            this.editingSecret = null;
          }
          this.model?.finishRequest("compose", "completed", "", request);
          await this.loadActiveSecrets();
          this.renderModals();
        } else {
          const words = problemWords(res?.code, "The entry could not be saved. Nothing was changed.");
          this.model?.noteAttempt("compose", words, request);
          errDiv.textContent = this.t(words);
          errDiv.style.display = "block";
        }
      });

      dialog.querySelector(".btn-make-password").addEventListener("click", () => this.makePassword());
      const sayMove = () => { dialog.querySelector(".site-change").textContent = this.siteChange(dialog); };
      for (const field of [".sec-url", ".sec-secret"]) dialog.querySelector(field).addEventListener("input", sayMove);
      sayMove();
      this.modalContainer.appendChild(dialog);
    } else if (this.approvalPrompt) {
      const prompt = this.approvalPrompt;
      const action = prompt.kind === "reveal" ? this.t("show the password for") : prompt.kind === "copy" ? (prompt.field === "username" ? this.t("copy the username of") : this.t("copy the password of")) : this.t("open the website of");
      const dialog = this.el("div", "osa-wallet-dialog-overlay osa-wallet-approval");
      dialog.setAttribute("data-human-only", ""); // reveal/copy/open is the person's approval, never the Assistant's
      dialog.innerHTML = `
        <div class="osa-wallet-dialog">
          <div class="osa-wallet-dialog-header">${this.t("An assistant is asking for your approval")}</div>
          <div class="osa-wallet-dialog-body">
            <p>${this.t("It would like to")} ${escapeHtml(action)} <strong>${escapeHtml(prompt.label)}</strong>. ${this.t("The assistant never sees the secret.")}</p>
          </div>
          <div class="osa-wallet-dialog-footer">
            <button class="os-btn os-btn-secondary btn-deny">${this.t("Deny")}</button>
            <button class="os-btn os-btn-primary btn-approve">${this.t("Allow")}</button>
          </div>
        </div>
      `;
      dialog.querySelector(".btn-deny").addEventListener("click", () => this.approveRequestedAction(false));
      dialog.querySelector(".btn-approve").addEventListener("click", () => this.approveRequestedAction(true));
      this.modalContainer.appendChild(dialog);
    }
  }

  /** Fills the open entry's password field with a new one. It stays covered; saved, it is copied like any other. */
  makePassword() {
    const find = selector => this.modalContainer.querySelector(selector), field = find(".sec-secret");
    if (!field) return;
    const length = Number(find(".make-length")?.value) || 20;
    field.value = randomPassword(length, find(".make-symbols")?.checked !== false);
    const said = find(".made-password");
    if (said) said.textContent = this.t("A new password of {length} characters is filled in. Save the entry, then copy it from there.", { length });
  }

  showFileSelector(mode, filters = []) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      Object.assign(overlay.style, {
        position: "fixed", inset: "0", zIndex: "9999",
        display: "flex", alignItems: "center", justifyContent: "center",
        background: "rgba(0,0,0,0.55)", backdropFilter: "blur(5px)"
      });
      const container = document.createElement("div");
      Object.assign(container.style, {
        width: "min(660px, calc(100vw - 16px))", height: "min(500px, calc(100vh - 16px))",
        boxShadow: "var(--os-shadow-lg)", borderRadius: "10px", overflow: "hidden"
      });
      overlay.appendChild(container);
      document.body.appendChild(overlay);

      this.createManagedComponent("file-manager/FileSelectorDialog", container, {
        mode, filters,
        onSelect: (result) => { overlay.remove(); resolve(result?.path || null); },
        onCancel: () =>         { overlay.remove(); resolve(null); }
      });
    });
  }

  async render() {
    return this.container;
  }

  destroy() {
    this.destroyed = true;
    if (this.importDialog?.step === "review") this.importDialog.forget(this.importDialog.found.importId);
    this.cancelReauth();
    this.clearRevealGrant("window-closed");
    this.revealedSecrets.clear();
    this.revealedValues.clear();
    this.syncRevealState();
    clearTimeout(this._onScreenRefresh);
    this.model.destroy();
    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      if (this._onKeyringsChanged) socket.off("keyrings-changed", this._onKeyringsChanged);
      if (this._onRevealRequested) socket.off("keyring:reveal-requested", this._onRevealRequested);
      if (this._onRevealGrantsEnded) socket.off("keyring:reveal-grants-ended", this._onRevealGrantsEnded);
    }
    super.destroy();
  }
}
