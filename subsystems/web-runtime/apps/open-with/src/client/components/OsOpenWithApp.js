import { OsAppShellBase, command, state, fileTypes, controlOwnsKey } from "@appmage/app-sdk";
import { appName, appNameMark } from "@appmage/app-sdk/app-name";
import { OpenWithModel } from "../OpenWithModel.js";

const empty = {
  type: "object",
  additionalProperties: false
};

const selectAppSchema = {
  type: "object",
  properties: {
    appId: {
      type: "string",
      maxLength: 128
    }
  },
  required: ["appId"],
  additionalProperties: false
};

const toggleOtherAppsSchema = {
  type: "object",
  properties: {
    visible: {
      type: "boolean"
    }
  },
  additionalProperties: false
};

const alwaysUseSchema = {
  type: "object",
  properties: {
    enabled: {
      type: "boolean"
    }
  },
  required: ["enabled"],
  additionalProperties: false
};


export class OsOpenWithApp extends OsAppShellBase {
  readChooserState = state({
    id: "open-with.state", private: { none: "the file being opened and the app chosen for it, never its contents" }, returns: "others",
    description: "Read current Open With chooser state, target file path, resolved MIME type, selected application, default application, and other apps visibility",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getState());

  readAvailableApps = state({
    id: "open-with.apps",
    description: "List recommended and other registered applications available in the chooser",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getApps());

  chooseApp = command({
    id: "open-with.app.select", risk: "local-write",
    description: "Select an application to open the file with by its registered application ID. The chooser itself is never selectable. Verified against the rendered selection.",
    inputSchema: selectAppSchema,
    verify: (_payload, result) => {
          const shown = this.model.rendered();
          return { passed: this.model.selectedAppId === result?.selectedAppId && (shown === null || shown.selectedAppId === result.selectedAppId), selectedAppId: this.model.selectedAppId, rendered: shown?.selectedAppId ?? null };
        }
  }, async (payload) => this.model.selectApp(payload.appId));

  toggleOtherApplications = command({
    id: "open-with.other-apps.toggle", risk: "local-write", everyday: true,
    description: "Toggle or set the visibility of other registered applications in the chooser. Verified against the rendered list.",
    inputSchema: toggleOtherAppsSchema,
    verify: (_payload, result) => {
          const shown = this.model.rendered();
          return { passed: this.model.showOtherApps === result?.showOtherApps && (shown === null || shown.showOtherApps === result.showOtherApps), showOtherApps: this.model.showOtherApps };
        }
  }, async (payload) => this.model.toggleOtherApps(payload.visible));

  setAlwaysUse = command({
    id: "open-with.always-use.set", risk: "local-write",
    description: "Set whether to always use the selected application for this file's MIME type (takes effect on submit). Verified against the rendered checkbox.",
    inputSchema: alwaysUseSchema,
    verify: (_payload, result) => {
          const shown = this.model.rendered();
          return { passed: this.model.alwaysUse === result?.alwaysUse && (shown === null || shown.alwaysUse === result.alwaysUse), alwaysUse: this.model.alwaysUse };
        }
  }, async (payload) => this.model.setAlwaysUse(payload.enabled));

  submitFile = command({
    id: "open-with.submit", risk: "outward",
    sameAction: { "DesktopAppRegistryRpc.setFileAssociation": "The word submit makes the command ask; it opens a file here and sends nothing." },
    description: "Open the file with the selected application and, if always-use is set, persist it as the default for the file type. Confirmed by re-reading the association store and observing the launched window or process. The chooser closes shortly after a successful submit.",
    inputSchema: empty,
    enabled: () => Boolean(this.model.selectedAppId && this.model.filePath) && !this.model.submitting,
    timeoutMs: 20_000,
    verify: async (_payload, result) => {
          const outcome = await this.model.verifySubmit(result);
          if (outcome.passed) this.model.closeAfterVerified();
          return outcome;
        }
  }, async () => this.model.submit());

  getApp = command({
    id: "open-with.app.get", intents: ["get the app that opens this file"], risk: "local-write", evidence: "result",
    description: "No app here opens this file: show the offered app (suggestedApp in open-with.state) in App Center, with its size and Install. Downloads and installs nothing by itself.",
    inputSchema: empty,
    enabled: () => Boolean(this.model.offeredApp())
  }, async () => this.model.getSuggestedApp());

  cancelChooser = command({
    id: "open-with.cancel", risk: "local-write", evidence: "event",
    description: "Close the chooser without launching an application or changing associations. In-window verification is not possible because the window closes; the window and controller disappearing is observed externally.",
    inputSchema: empty
  }, async () => this.model.cancel());


  static styles = `${OsAppShellBase.styles}
    .osa-open-with-host {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      padding: 8px 20px 16px;
      gap: 12px;
      overflow: hidden;
      background: var(--bs-body-bg);
      color: var(--bs-body-color);
      box-sizing: border-box;
    }
    .oow-head { display: grid; grid-template-columns: 40px minmax(0, 1fr); align-items: center; gap: 12px; }
    .oow-file-icon {
      inline-size: 40px; block-size: 40px; border-radius: var(--os-radius-md);
      display: grid; place-items: center; font-size: 1.5rem;
      color: var(--os-accent, var(--bs-primary));
      background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 14%, transparent);
    }
    .oow-file-name {
      font-size: var(--os-text-md); font-weight: 650; color: var(--bs-heading-color);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; unicode-bidi: plaintext;
    }
    .oow-file-meta { font-size: var(--os-text-xs); color: var(--bs-secondary-color); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .oow-section-title { font-size: var(--os-text-xs); font-weight: 650; color: var(--bs-secondary-color); margin: 0; }
    .oow-body { display: flex; flex-direction: column; gap: 8px; min-block-size: 0; flex: 1 1 auto; overflow-y: auto; padding: 2px; margin: -2px; }
    .oow-head-text { min-inline-size: 0; }
    .oow-apps-list { display: flex; flex-direction: column; gap: 2px; }
    .oow-tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 112px), 1fr)); gap: 8px; }
    .oow-app-item {
      display: flex; align-items: center; gap: 10px;
      padding: 7px 10px; border-radius: var(--os-radius-sm);
      cursor: pointer; background: transparent; border: 1px solid transparent;
      text-align: start; inline-size: 100%; min-inline-size: 0; color: var(--bs-body-color); user-select: none;
      transition: background var(--os-motion-duration-base), border-color var(--os-motion-duration-base), transform var(--os-motion-duration-base);
    }
    .oow-tiles .oow-app-item {
      flex-direction: column; justify-content: center; gap: 8px; padding: 14px 8px 10px; text-align: center;
      border-color: var(--bs-border-color-translucent);
      background: color-mix(in srgb, var(--os-scrim-color) 10%, transparent);
    }
    .oow-app-item:hover { background: var(--os-hover-bg); }
    .oow-tiles .oow-app-item:hover { transform: translateY(-1px); }
    .oow-app-item:active { transform: scale(.98); }
    .oow-app-item:focus-visible { outline: 2px solid var(--os-focus-ring, var(--os-accent)); outline-offset: 1px; }
    .oow-app-item[data-selected="true"] {
      background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 16%, transparent);
      border-color: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 55%, transparent);
    }
    .oow-app-icon { position: relative; inline-size: 28px; block-size: 28px; flex: none; display: grid; place-items: center; }
    .oow-tiles .oow-app-icon { inline-size: 44px; block-size: 44px; }
    .oow-app-icon img, .oow-app-icon .os-img-fallback { grid-area: 1 / 1; inline-size: 100%; block-size: 100%; object-fit: contain; }
    .oow-app-icon .os-img-fallback { display: grid; place-items: center; font-size: 1.2rem; color: var(--os-accent, var(--bs-primary)); }
    .oow-app-name { font-size: var(--os-text-sm); font-weight: 550; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-inline-size: 100%; }
    .oow-app-badge { font-size: var(--os-text-2xs, 10px); color: var(--os-accent, var(--bs-primary)); font-weight: 650; }
    .oow-tiles .oow-app-item:not([data-default="true"]) .oow-app-badge { visibility: hidden; }
    .oow-empty { font-size: var(--os-text-sm); color: var(--bs-secondary-color); padding: 10px 2px; }
    .oow-other-toggle {
      align-self: flex-start; display: inline-flex; align-items: center; gap: 6px;
      background: transparent; border: 0; border-radius: var(--os-radius-sm); padding: 6px 4px;
      color: var(--os-accent, var(--bs-primary)); font-size: var(--os-text-xs); font-weight: 600; cursor: pointer;
    }
    .oow-other-toggle:hover { background: var(--os-hover-bg); }
    .oow-other-toggle:focus-visible { outline: 2px solid var(--os-focus-ring, var(--os-accent)); outline-offset: 1px; }
    .oow-other-toggle i { transition: transform var(--os-motion-duration-base); }
    .oow-other-toggle[aria-expanded="true"] i { transform: rotate(180deg); }
    .oow-search {
      inline-size: 100%; box-sizing: border-box; padding: 7px 10px; font-size: var(--os-text-sm);
      border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm);
      background: var(--os-surface-2, var(--bs-tertiary-bg)); color: inherit;
    }
    .oow-other-apps-list { flex: 0 0 auto; max-block-size: 200px; overflow-y: auto; }
    .oow-error {
      display: flex; gap: 8px; align-items: flex-start; padding: 8px 10px; border-radius: var(--os-radius-sm);
      font-size: var(--os-text-xs); color: var(--bs-danger-text-emphasis, var(--bs-danger));
      background: color-mix(in srgb, var(--bs-danger) 12%, transparent);
    }
    .oow-footer { display: flex; flex-direction: column; gap: 12px; padding-block-start: 12px; border-block-start: 1px solid var(--bs-border-color-translucent); flex: none; }
    .oow-checkbox-label { display: flex; align-items: center; gap: 8px; font-size: var(--os-text-sm); cursor: pointer; user-select: none; }
    .oow-checkbox-label input { inline-size: 16px; block-size: 16px; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer; flex: none; }
    .oow-checkbox-label[data-disabled="true"] { cursor: default; color: var(--bs-secondary-color); }
    .oow-hint { font-size: var(--os-text-xs); color: var(--bs-secondary-color); margin-block-start: -6px; padding-inline-start: 24px; }
    .oow-buttons { display: flex; justify-content: flex-end; gap: 10px; }
    .oow-btn {
      min-inline-size: 88px; padding: 8px 18px; font-size: var(--os-button-size); border-radius: var(--os-button-radius);
      cursor: pointer; border: 1px solid var(--bs-border-color); background: transparent; color: var(--bs-body-color);
      font-weight: var(--os-button-weight); transition: background var(--os-motion-duration-base), filter var(--os-motion-duration-base), transform var(--os-motion-duration-base);
      max-inline-size: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .oow-btn-primary { background: var(--os-accent, var(--bs-primary)); color: var(--os-on-color); border-color: transparent; }
    .oow-btn-primary:hover { filter: brightness(1.08); }
    .oow-btn:hover:not(.oow-btn-primary) { background: var(--os-hover-bg); }
    .oow-get { align-self: flex-start; }
    .oow-btn:active { transform: scale(.98); }
    .oow-btn:focus-visible { outline: 2px solid var(--os-focus-ring, var(--os-accent)); outline-offset: 1px; }
    .oow-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    @media (max-width: 420px) {
      .osa-open-with-host { padding-inline: 12px; }
      .oow-buttons { flex-direction: column-reverse; }
      .oow-btn { inline-size: 100%; }
    }
  `;

  constructor(config = {}) {
    // A dialog window: close is its only window button, no app menu, no resize edges (OsAppShellBase `dialog`).
    super({ appId: "org.appmage.OpenWith", title: "Open With", dialog: true, menuEnabled: false, ...config });
    const filePath = this.launchIntent.file || config.filePath || "";
    const setDefaultParam = this.launchIntent.tab === "default" || Boolean(config.alwaysUse);

    this.model = new OpenWithModel({
      filePath,
      alwaysUse: setDefaultParam,
      backend: {
        rpc: (method, params) => this.rpc(method, params),
        closeSoon: delay => { clearTimeout(this._closeTimer); this._closeTimer = setTimeout(() => window.AppMageWindow?.control("close"), delay); },
        rendered: () => this.renderedState()
      },
      delegate: {
        onSelectApp: () => this.renderContent(),
        onToggleOtherApps: () => this.renderContent(),
        onAlwaysUseChange: (enabled) => this._onAlwaysUseChange(enabled),
        onStateChange: () => this.renderContent()
      }
    });


    this.applyStyles("OsOpenWithApp-style", this.constructor.styles);
  }

  get filePath() { return this.model.filePath; }
  set filePath(val) { this.model.filePath = val; }
  get mimeType() { return this.model.mimeType; }
  set mimeType(val) { this.model.mimeType = val; }
  get selectedAppId() { return this.model.selectedAppId; }
  set selectedAppId(val) { this.model.selectedAppId = val; }
  get defaultAppId() { return this.model.defaultAppId; }
  set defaultAppId(val) { this.model.defaultAppId = val; }
  get recommendedApps() { return this.model.recommendedApps; }
  set recommendedApps(val) { this.model.recommendedApps = val; }
  get allApps() { return this.model.allApps; }
  set allApps(val) { this.model.allApps = val; }
  get showOtherApps() { return this.model.showOtherApps; }
  set showOtherApps(val) { this.model.showOtherApps = val; }
  get alwaysUse() { return this.model.alwaysUse; }
  set alwaysUse(val) { this.model.alwaysUse = val; }

  async initialize() {
    await super.initialize();

    this.host = this.el("div", "osa-open-with-host");
    this.workspaceHost.appendChild(this.host);
    // Standard dialog keys run the same commands as the buttons (Enter = Open, Escape = Cancel).
    this._onKeydown = event => this.handleDialogKey(event);
    document.addEventListener("keydown", this._onKeydown);

    await this.loadData();
  }

  handleDialogKey(event) {
    if (event.defaultPrevented || event.isComposing) return;
    const interactive = controlOwnsKey(event) || ["INPUT", "TEXTAREA"].includes(String(event.target?.tagName || "").toUpperCase());
    const commandId = event.key === "Escape" ? "open-with.cancel" : event.key === "Enter" && !interactive ? "open-with.submit" : null;
    if (!commandId) return;
    event.preventDefault?.();
    this.applicationContract?.execute(commandId, {}).catch(error => this.log.warn("Open With key command failed", { commandId, code: error.code, message: error.message }));
  }

  /** What is actually rendered, for command verification. Null until the first render. */
  renderedState() {
    if (!this.host || !this.host.querySelector(".oow-footer")) return null;
    return {
      selectedAppId: this.host.querySelector('.oow-app-item[data-selected="true"]')?.dataset.appId ?? null,
      showOtherApps: Boolean(this.host.querySelector(".oow-other-apps-list")),
      alwaysUse: Boolean(this.host.querySelector("#oow-always-use")?.checked)
    };
  }

  async loadData() {
    if (!this.filePath) {
      this.host.replaceChildren(this.el("div", "oow-empty", this.t("No file specified to open.")));
      return;
    }
    try {
      // One answer from the registry: the apps that open this type (best first), the default, and the other apps that
      // take a file. Never the whole app list: App Center or Settings cannot open a file.
      const associations = await this.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: this.filePath });
      this.model.setAssociations({
        mimeType: associations.mimeType,
        apps: associations.apps || [],
        defaultAppId: associations.defaultAppId,
        otherApps: Array.isArray(associations.otherApps) ? associations.otherApps : [],
        suggestedApp: associations.suggestedApp
      });
      this.renderContent();
    } catch (err) {
      this.log.warn("Open With could not read the apps for this file", { code: err?.code, message: err?.message });
      const box = this.el("div", "oow-error");
      box.setAttribute("role", "alert");
      box.append(this.el("i", "bi bi-exclamation-circle"), this.el("span", "", this.t("The apps for this file could not be listed. Close this window and try again.")));
      this.host.replaceChildren(box);
    }
  }

  /** The file's name, type label and folder, from the one shared file-type table. */
  fileFacts() {
    const name = String(this.filePath).split("/").pop() || this.filePath;
    const type = fileTypes.fileType(name);
    const folder = String(this.filePath).slice(0, Math.max(0, String(this.filePath).length - name.length - 1)) || "/";
    return { name, ext: type.ext, typeLabel: this.t(type.label, type.params || undefined), icon: type.icon, folder };
  }

  appName(appId) {
    return this.model.selectableApps().find(app => app.id === appId)?.name || "";
  }

  renderContent() {
    if (!this.host) return;
    const hadFocus = this.host.contains?.(document.activeElement) ? document.activeElement : null;
    const focusAppId = hadFocus?.dataset?.appId || null;
    const searchFocused = hadFocus?.classList?.contains("oow-search");
    this.releaseCommandBindings(this.host);
    this.host.replaceChildren();

    // Header: what is being opened, in words, never a raw path row.
    const facts = this.fileFacts();
    const head = this.el("header", "oow-head");
    const fileIcon = this.el("div", "oow-file-icon");
    fileIcon.append(this.el("i", `bi ${facts.icon}`));
    fileIcon.firstChild.setAttribute("aria-hidden", "true");
    const titles = this.el("div", "oow-head-text");
    const fileName = this.el("div", "oow-file-name");
    fileName.id = "oow-file-name";
    fileName.textContent = facts.name;
    fileName.title = this.filePath;
    fileName.setAttribute("data-i18n-skip", "");
    const meta = this.el("div", "oow-file-meta");
    meta.textContent = `${facts.typeLabel} · ${facts.folder}`;
    meta.setAttribute("data-i18n-skip", "");
    titles.append(fileName, meta);
    head.append(fileIcon, titles);
    // The heading sits in the window bar beside Close (OsAppShellBase dialog), not in an empty strip above it.
    if (this.chrome && typeof this.setDialogHeader === "function") this.setDialogHeader(head);
    else this.host.append(head);
    this.host.setAttribute?.("aria-labelledby", "oow-file-name");

    const body = this.el("div", "oow-body");
    body.append(this.el("h2", "oow-section-title", this.t("Open with")));
    const tiles = this.el("div", "oow-apps-list oow-tiles");
    tiles.setAttribute("role", "listbox");
    tiles.setAttribute("aria-label", this.t("Apps that open this file"));
    const offered = this.model.offeredApp();
    if (offered) {
      body.append(this.el("div", "oow-empty", `${this.t("No app on this computer opens this type of file.")} ${this.t("{app} can open it. You get it in App Center.", { app: offered.name })}`));
      body.append(this.button("oow-btn oow-btn-primary oow-get", this.escapeHtml(this.t("Get {app}", { app: offered.name })), { commandId: "open-with.app.get" }));
      body.append(this.el("div", "oow-empty", this.t("App Center shows its size first. Nothing is downloaded until you choose Install. Then open the file again.")));
    } else if (this.recommendedApps.length === 0) {
      body.append(this.el("div", "oow-empty", this.t("No app on this computer opens this type of file. Pick one from more apps.")));
    } else {
      for (const app of this.recommendedApps) tiles.appendChild(this.renderAppItem(app));
      body.append(tiles);
    }

    const otherApps = this.model.getOtherApps();
    if (otherApps.length > 0) {
      const otherToggle = this.button(
        "oow-other-toggle",
        `<span>${this.escapeHtml(this.showOtherApps ? this.t("Fewer apps") : this.t("More apps"))}</span><i class="bi bi-chevron-down" aria-hidden="true"></i>`,
        { commandId: "open-with.other-apps.toggle" }
      );
      otherToggle.setAttribute("aria-expanded", String(this.showOtherApps));
      body.appendChild(otherToggle);
    }

    if (this.showOtherApps && otherApps.length > 0) {
      const search = this.el("input", "oow-search");
      search.type = "search";
      search.placeholder = this.t("Search apps");
      search.setAttribute("aria-label", this.t("Search apps"));
      search.value = this.otherFilter || "";
      const otherList = this.el("div", "oow-apps-list oow-other-apps-list");
      otherList.setAttribute("role", "listbox");
      otherList.setAttribute("aria-label", this.t("More apps"));
      const draw = () => {
        const query = String(this.otherFilter || "").trim().toLowerCase();
        this.releaseCommandBindings(otherList);
        otherList.replaceChildren();
        const shown = otherApps.filter(app => !query || String(app.name || app.id).toLowerCase().includes(query));
        if (shown.length === 0) otherList.append(this.el("div", "oow-empty", this.t("No app matches that name.")));
        for (const app of shown) otherList.appendChild(this.renderAppItem(app, { compact: true }));
      };
      search.addEventListener("input", () => { this.otherFilter = search.value; draw(); });
      draw();
      body.append(search, otherList);
      if (searchFocused) queueMicrotask(() => search.focus());
    }
    this.host.appendChild(body);

    if (this.model.error) {
      const box = this.el("div", "oow-error");
      box.setAttribute("role", "alert");
      box.append(this.el("i", "bi bi-exclamation-circle"), this.el("span", "", this.errorText(this.model.error)));
      this.host.appendChild(box);
    }

    // Footer: "Always open .log files with Text Editor", then Cancel / Open.
    const footer = this.el("div", "oow-footer");
    const selectedName = this.appName(this.selectedAppId);
    const rememberable = this.model.canRemember();
    const checkboxLabel = this.el("label", "oow-checkbox-label");
    checkboxLabel.setAttribute("data-disabled", String(!rememberable));
    const checkbox = this.el("input");
    checkbox.type = "checkbox";
    checkbox.id = "oow-always-use";
    checkbox.checked = this.alwaysUse && rememberable;
    checkbox.disabled = !rememberable;
    this.bindCommand(checkbox, {
      commandId: "open-with.always-use.set",
      event: "change",
      input: ({ element }) => ({ enabled: element.checked })
    });
    const alwaysText = facts.ext
      ? this.t("Always open .{ext} files with {app}", { ext: facts.ext, app: selectedName || this.t("this app") })
      : this.t("Always open this type of file with {app}", { app: selectedName || this.t("this app") });
    checkboxLabel.append(checkbox, this.el("span", "", alwaysText));
    if (this.selectedAppId || !offered) footer.appendChild(checkboxLabel);   // with no app to choose there is nothing to remember
    if (this.selectedAppId && !rememberable && this.mimeType) {
      footer.appendChild(this.el("div", "oow-hint", (this.t("{app} can open this file once, but it is not made for this type, so it can't be remembered.", { app: selectedName || this.t("This app") }))));
    }

    const buttons = this.el("div", "oow-buttons");
    const btnCancel = this.button("oow-btn", this.t("Cancel"), { commandId: "open-with.cancel" });
    const btnOpen = this.button("oow-btn oow-btn-primary", this.escapeHtml(selectedName ? this.t("Open with {app}", { app: selectedName }) : this.t("Open")), { commandId: "open-with.submit" });
    btnOpen.disabled = !this.selectedAppId || this.model.submitting;
    buttons.append(btnCancel, btnOpen);
    footer.appendChild(buttons);
    this.host.appendChild(footer);

    // Keep the keyboard where it was: the selected app gets focus after a re-render or on first show.
    const target = focusAppId ? this.host.querySelector(`.oow-app-item[data-app-id="${globalThis.CSS?.escape ? globalThis.CSS.escape(focusAppId) : focusAppId}"]`) : (!hadFocus && !this._focusedOnce ? this.host.querySelector('.oow-app-item[data-selected="true"]') : null);
    if (target) { this._focusedOnce = true; queueMicrotask(() => target.focus?.()); }
    globalThis.requestAnimationFrame?.(() => this.fitWindow());
  }

  /** What the content needs, top to bottom: the body at its full height, everything else as drawn. */
  contentHeight() {
    if (!this.host) return 0;
    const stack = (node) => {
      const style = globalThis.getComputedStyle?.(node);
      const gap = parseFloat(style?.rowGap) || 0;
      const padding = (parseFloat(style?.paddingTop) || 0) + (parseFloat(style?.paddingBottom) || 0);
      const parts = [...node.children].filter(part => part.offsetHeight > 0 || part.classList.contains("oow-body"));
      // The body stretches to fill the window, so its own height is the window's, not what it needs: add up its rows.
      const sum = parts.reduce((total, part) => total + (part.classList.contains("oow-body") ? stack(part) : part.offsetHeight), 0);
      return sum + gap * Math.max(0, parts.length - 1) + padding;
    };
    return Math.ceil(stack(this.host));
  }

  /**
   * The window is as tall as its content (it grows when More apps opens) and, the first time, sits centred over the
   * window it was opened from (the server names it: openerView/openerWindow). Without one, it stays where the
   * compositor put it. Sizes go to the compositor in its own pixels: the page may be zoomed (CSS px != logical px).
   */
  async fitWindow() {
    const contentHeight = this.contentHeight();
    if (!contentHeight) return;
    if (this._fitting) { this._refit = true; return; }
    this._fitting = true;
    try {
      const query = typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
      const openerView = Number(query.get("openerView"));
      const openerWindow = query.get("openerWindow");
      const views = (await this.rpc("DesktopWindowRpc.listCompositorViews", {}).catch(() => null))?.views || [];
      // An in-shell window's compositor title carries its window instance id ("Files | shared-org.appmage.Files - ...").
      const byInstance = (id) => id && views.find(v => typeof v.title === "string" && v.title.includes(`| ${id} `));
      const own = byInstance(this.windowInstanceId);
      if (!own) { this.fitDialogToContent?.(contentHeight); return; }
      const zoom = own.width > 0 && globalThis.innerWidth > 0 ? own.width / globalThis.innerWidth : 1;
      const size = { width: Math.round(own.width), height: this.dialogHeight((this.chrome?.offsetHeight || 0) + contentHeight, zoom) };
      let rect = null;
      if (!this._placed) {
        this._placed = true;
        const opener = views.find(v => openerView > 0 && Number(v.id ?? v.viewId) === openerView) || byInstance(openerWindow);
        if (opener) rect = this.rectOver(opener, size);
      }
      if (!rect && Math.abs(Number(own.height) - size.height) >= 4) rect = this.rectOver(own, size, { keepTop: true });
      if (rect) await this.rpc("DesktopWindowRpc.placeWindow", { app: "org.appmage.OpenWith", rect });
    } catch (error) {
      this.log.debug?.("Open With keeps its size and place", { error: error?.message });
    } finally {
      this._fitting = false;
      if (this._refit) { this._refit = false; globalThis.requestAnimationFrame?.(() => this.fitWindow()); }
    }
  }

  /** The window height, in the compositor's pixels, for `cssHeight` of page: 260 to 680, never taller than the screen. */
  dialogHeight(cssHeight, zoom = 1) {
    const screenH = globalThis.screen?.availHeight || 900;
    return Math.round(Math.min(680, screenH - 80, Math.max(260, cssHeight * zoom)));
  }

  /**
   * A rect of `size` centred over `view` (with keepTop, at its top: a window that grows keeps its heading where it
   * was), kept on its screen.
   */
  rectOver(view, { width, height }, { keepTop = false } = {}) {
    const x = Number(view.localX ?? view.x), y = Number(view.localY ?? view.y), w = Number(view.width), h = Number(view.height);
    if (![x, y, w, h, width, height].every(Number.isFinite)) return null;
    const screenW = globalThis.screen?.availWidth || x + w, screenH = globalThis.screen?.availHeight || y + h;
    const left = Math.max(0, Math.min(screenW - width, Math.round(x + (w - width) / 2)));
    const top = Math.max(0, Math.min(screenH - height, Math.round(keepTop ? y : y + (h - height) / 2)));
    return { x: left, y: top, width, height };
  }


  /** A failure in plain words: what happened and what still holds. */
  errorText(error) {
    const code = error?.code || "";
    if (error?.launched) return this.t("The file opened, but this choice could not be remembered. It will ask again next time.");
    if (code === "APP_CENTER_NOT_SHOWN") return this.t("App Center did not open. Try again.");
    if (code === "LAUNCH_NOT_OBSERVED" || code === "LAUNCH_FAILED" || code === "APP_NOT_FOUND") return this.t("That app did not open. Try another app.");
    if (code === "CONTROL_NOT_ACTIONABLE") return this.t("This app can't be remembered for this type of file. Untick the box or pick a recommended app.");
    return this.t("The file could not be opened. Try again.");
  }

  /** Arrow keys move through the app lists like one list box; Enter on an app opens the file with it. */
  handleListKey(event, item) {
    const keys = ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "Enter"];
    if (!keys.includes(event.key) || event.isComposing) return;
    event.preventDefault?.();
    if (event.key === "Enter") {
      this.applicationContract?.execute("open-with.app.select", { appId: item.dataset.appId })
        .then(() => this.applicationContract?.execute("open-with.submit", {}))
        .catch(error => this.log.warn("Open With keyboard open failed", { code: error.code, message: error.message }));
      return;
    }
    const all = [...this.host.querySelectorAll(".oow-app-item[data-app-id]")];
    const at = all.indexOf(item);
    const rtl = globalThis.getComputedStyle?.(this.host)?.direction === "rtl";
    const forward = event.key === "ArrowDown" || event.key === (rtl ? "ArrowLeft" : "ArrowRight");
    const next = event.key === "Home" ? all[0] : event.key === "End" ? all[all.length - 1] : all[Math.max(0, Math.min(all.length - 1, at + (forward ? 1 : -1)))];
    if (next && next !== item) {
      this.applicationContract?.execute("open-with.app.select", { appId: next.dataset.appId }).catch(error => this.log.warn("Open With keyboard select failed", { code: error.code }));
    }
  }

  renderAppItem(app, { compact = false } = {}) {
    const isSelected = this.selectedAppId === app.id;
    const isDefault = this.defaultAppId === app.id;
    const rawIcon = String(app.icon ?? "");
    // Icon names only ever reach an encoded URL or a fixed class: never raw into markup.
    const iconName = /^[A-Za-z0-9._-]{1,96}$/u.test(rawIcon) ? rawIcon : "application-x-executable";
    const glyph = /^(bi-)?[a-z0-9-]{1,64}$/u.test(rawIcon) && rawIcon.startsWith("bi-") ? rawIcon : "bi-app";
    const icon = `<span class="oow-app-icon"><img src="/assets/icons?name=${encodeURIComponent(iconName)}" alt="" loading="lazy" decoding="async"><span class="os-img-fallback"><i class="${this.escapeHtml(glyph)}" aria-hidden="true"></i></span></span>`;
    const badge = !compact ? `<span class="oow-app-badge">${this.escapeHtml(isDefault ? this.t("Default") : " ")}</span>` : "";
    const label = `${icon}<span class="oow-app-name" ${appNameMark(app)}>${this.escapeHtml(appName(app, (name) => this.t(name)))}</span>${badge}`;

    const item = this.button(
      `oow-app-item${isSelected ? " active" : ""}`,
      label,
      {
        commandId: "open-with.app.select",
        input: { appId: app.id }
      }
    );
    item.setAttribute("data-selected", String(isSelected));
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(isSelected));
    if (isDefault) item.setAttribute("data-default", "true");
    item.title = appName(app, (name) => this.t(name));
    item.dataset.appId = app.id;
    item.tabIndex = isSelected ? 0 : -1;
    // not-a-text-field: an app row
    item.addEventListener?.("keydown", event => this.handleListKey(event, item));
    item.addEventListener?.("dblclick", () => this.applicationContract?.execute("open-with.submit", {}).catch(error => this.log.warn("Open With double-click open failed", { code: error.code })));
    return item;
  }

  _onAlwaysUseChange(enabled) {
    const checkbox = this.host?.querySelector("#oow-always-use");
    if (checkbox) checkbox.checked = enabled;
  }

  async render() {
    return this.container;
  }

  destroy() {
    if (this._onKeydown) document.removeEventListener("keydown", this._onKeydown);
    clearTimeout(this._closeTimer);
    this.releaseCommandBindings(this.host);
    this.model.destroy();
    super.destroy();
  }
}

export default OsOpenWithApp;
