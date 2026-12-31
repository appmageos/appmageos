import { OsAppShellBase, command, state } from "@appmage/app-sdk";
import { sessionFormatsTag } from "@appmage/app-sdk/region-formats";
import { JOB_WORDS, PRINTER_WORDS, PrintQueueModel, REASON_WORDS } from "../PrintQueueModel.js";

const empty = {
  type: "object",
  additionalProperties: false
};

const printerSchema = {
  type: "object",
  properties: {
    printer: {
      type: "string",
      maxLength: 128
    }
  },
  required: ["printer"],
  additionalProperties: false
};

const jobSchema = {
  type: "object",
  properties: {
    id: {
      type: "string",
      maxLength: 128
    }
  },
  required: ["id"],
  additionalProperties: false
};


/** A command waits this long for an administrator's answer; the change goes on after that, and the lists tell how it ended. */
const APPROVAL_WAIT_MS = 20_000;
/** Print jobs change without telling anyone, so an open window asks this often. */
const POLL_MS = 5000;
const FAILED = {
  "print-queue.printer.pause": "The printer couldn't be paused. Try again.",
  "print-queue.printer.resume": "The printer couldn't be resumed. Try again.",
  "print-queue.job.cancel": "The print job couldn't be cancelled. Try again.",
  "print-queue.job.retry": "The print job couldn't be printed again. The print system may not have kept it."
};

export class OsPrintQueueApp extends OsAppShellBase {
  readQueueState = state({
    id: "print-queue.state",
    description: "Read the whole Print Queue: printers, jobs, their total counts, loading, and whether the print system answered (lastRefreshError)",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getState());

  readPrinters = state({
    id: "print-queue.printers", private: { none: "the printers of this computer and whether they work" }, returns: "others",
    description: "List discovered CUPS printer destinations and their operational states. With an error field the print system did not answer: the list may be old or empty and does not mean there are no printers",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getPrinters());

  readJobs = state({
    id: "print-queue.jobs", private: { none: "names of the documents being printed and how far they are, never their text" }, returns: "others",
    description: "List current CUPS print jobs across all queues: title (the document; missing for other people's jobs), printer, state, and the reason of a problem. Finished means that the printer took it. With an error field the print system did not answer and the list may be old or empty",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getJobs());

  refreshQueue = command({
    id: "print-queue.refresh", risk: "local-write", everyday: true,
    description: "Refresh printer destinations and active print jobs from CUPS.",
    inputSchema: empty,
    verify: (_payload, result) => ({
          passed: Boolean(result?.refreshed),
          refreshed: true
        })
  }, async () => this.model.refresh());

  pausePrinter = command({
    id: "print-queue.printer.pause", risk: "privileged", timeoutMs: 30_000,
    description: "Pause one printer, by its name in print-queue.printers, for everyone on this computer; waiting jobs stay. An administrator is asked in the window. With finished false the question is still open: read the list again before saying that it is done.",
    inputSchema: printerSchema,
    verify: (payload, result) => ({
          passed: result?.finished === false || result?.isPaused === true, ...(result?.finished === false ? { pending: true } : {}),
          printer: payload.printer
        })
  }, async (payload) => this.whenApproved("print-queue.printer.pause", this.model.pausePrinter(payload.printer)));

  resumePrinter = command({
    id: "print-queue.printer.resume", risk: "privileged", timeoutMs: 30_000,
    description: "Resume a paused printer, by its name in print-queue.printers, for everyone on this computer. An administrator is asked in the window. With finished false the question is still open: read the list again before saying that it is done.",
    inputSchema: printerSchema,
    verify: (payload, result) => ({
          passed: result?.finished === false || result?.isPaused === false, ...(result?.finished === false ? { pending: true } : {}),
          printer: payload.printer
        })
  }, async (payload) => this.whenApproved("print-queue.printer.resume", this.model.resumePrinter(payload.printer)));

  cancelJob = command({
    id: "print-queue.job.cancel", risk: "local-write", timeoutMs: 30_000,
    description: "Cancel one job that hasn't ended, by its ID in print-queue.jobs. For someone else's job an administrator is asked in the window. With finished false the question is still open: read the list again before saying that it is done.",
    inputSchema: jobSchema,
    verify: (payload, result) => ({
          passed: result?.finished === false || result?.cancelled === true, ...(result?.finished === false ? { pending: true } : {}),
          id: payload.id
        })
  }, async (payload) => this.whenApproved("print-queue.job.cancel", this.model.cancelJob(payload.id)));

  retryJob = command({
    id: "print-queue.job.retry", risk: "local-write", timeoutMs: 30_000,
    description: "Print one ended job again, by its ID in print-queue.jobs; only if the print system kept it. For someone else's job an administrator is asked in the window. With finished false the question is still open: read the list again before saying that it is done.",
    inputSchema: jobSchema,
    verify: (payload, result) => ({
          passed: result?.finished === false || result?.retried === true, ...(result?.finished === false ? { pending: true } : {}),
          id: payload.id
        })
  }, async (payload) => this.whenApproved("print-queue.job.retry", this.model.retryJob(payload.id)));


  static styles = `${OsAppShellBase.styles}
    .peripheral-app{padding:24px;height:100%;overflow:auto;background:var(--bs-body-bg);color:var(--bs-body-color)}
    .peripheral-section-title{margin-top:16px;margin-bottom:8px;font-size:0.75rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--bs-secondary-color)}
    .peripheral-list{display:flex;flex-direction:column;border:1px solid var(--bs-border-color);border-radius:var(--os-radius-md);overflow:hidden;margin-bottom:16px;background:color-mix(in srgb, var(--os-scrim-color) 5%, transparent)}
    .peripheral-row{display:flex;align-items:center;gap:14px;padding:12px 16px;border-bottom:1px solid var(--bs-border-color-translucent)}
    .peripheral-row:last-child{border:0}
    .peripheral-row>span{flex:1;display:flex;flex-direction:column}
    .peripheral-row strong{font-size:0.875rem}
    .peripheral-row small{font-size:0.75rem;color:var(--bs-secondary-color)}
    .peripheral-row>span{min-width:0}
    .peripheral-row strong{overflow-wrap:anywhere}
    .peripheral-trouble{color:var(--bs-danger-text-emphasis);font-weight:600}
    .peripheral-actions{display:flex;gap:8px}
    .peripheral-btn{border:1px solid var(--bs-border-color);border-radius:var(--os-button-radius);padding:6px 12px;background:var(--bs-secondary-bg);color:inherit;font-size:0.75rem;font-weight:var(--os-button-weight);cursor:pointer;transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
    .peripheral-btn:hover{background:var(--os-hover-bg, rgba(127,127,127,0.15))}
    .peripheral-btn:disabled{opacity:0.5;cursor:not-allowed}
    .peripheral-error{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 16px;margin-bottom:16px;border:1px solid var(--bs-border-color);border-radius:var(--os-radius-md);font-size:0.8125rem}
    .peripheral-empty{padding:20px;text-align:center;font-size:0.8125rem;color:var(--bs-secondary-color);margin:0}
  `;

  constructor(config = {}) {
    super({ appId: "org.appmage.PrintQueue", title: "Print Queue", tabsEnabled: false, titlebar: (app) => app.titlebarSpec(), ...config });

    this.model = config.model || new PrintQueueModel({
      delegate: {
        onRefresh: async () => {
          const [printers, snapshot] = await Promise.all([
            this.rpc("SystemRpc.getPrinters"),
            this.rpc("SystemRpc.getPrintJobSnapshot")
          ]);
          if (!snapshot?.queries?.notCompleted?.ok || !snapshot?.queries?.completed?.ok) {   // half an answer would show a list without its jobs
            throw new Error("CUPS print job queries failed");
          }
          return {
            printers: printers || [],
            jobs: snapshot?.jobs || [],
            queries: snapshot?.queries || { notCompleted: { ok: true }, completed: { ok: true } }
          };
        },
        onPausePrinter: async (printer, paused) => {
          return this.administratorRpc("SystemRpc.setPrinterPaused", { printer, paused });
        },
        onCancelJob: async (id) => {
          return this.administratorRpc("SystemRpc.cancelPrintJob", { id });
        },
        onRetryJob: async (id) => {
          return this.administratorRpc("SystemRpc.retryPrintJob", { id });
        },
        onRender: () => this.renderContent()
      }
    });


    this.applyStyles("OsPrintQueueApp-style", this.constructor.styles);
  }

  /** The window title names the app; Refresh (print-queue.refresh) is the one title bar action. */
  titlebarSpec() {
    return {
      title: { text: () => "Print Queue" },
      trailing: [{ id: "print-queue.refresh", kind: "button", command: "print-queue.refresh", icon: "arrow-clockwise", label: "Refresh", priority: 80 }]
    };
  }

  /** Pausing a printer or changing someone else's job asks for an administrator; one's own job doesn't. */
  async administratorRpc(method, params) {
    try {
      return await this.rpc(method, params);
    } catch (error) {
      if (error?.code !== "ADMIN_REQUIRED" && !/administrator/iu.test(String(error?.message))) throw error;
      const elevationToken = await this.requestElevationForApp({ id: "org.appmage.PrintQueue", name: this.t("Print Queue") }, ["settings.system"]);
      if (!elevationToken) throw error; // the person closed the question
      return this.rpc(method, params, { elevationToken });
    }
  }

  /** A person needs time to type a password: that is no failure of the command. */
  async whenApproved(commandId, change) {
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, this.approvalWaitMs ?? APPROVAL_WAIT_MS, null); });
    try {
      const result = await Promise.race([change, late]);
      if (result) return result;
    } finally { clearTimeout(timer); }
    change.catch(error => this.sayFailed(commandId, error));
    return { finished: false, note: "Not finished yet; the window may still ask for an administrator" };
  }

  sayFailed(commandId, error) {
    if (this.destroyed || ["ADMIN_REQUIRED", "COMMAND_BUSY"].includes(error?.code)) return;   // the person closed the administrator's question, or it is still open
    if (this.model.lastRefreshError) return;   // no answer: the window says so already, and nothing is known to have failed
    this.actionError = this.t(FAILED[commandId]);
    this.renderContent();
  }

  get printers() { return this.model.printers; }
  get jobs() { return this.model.jobs; }

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Print Queue"));


    this.setMenuModel([
      {
        label: this.t("Refresh"),
        icon: "arrow-clockwise",
        action: () => this.applicationContract.execute("print-queue.refresh").catch(() => {})
      },
      {
        label: this.t("Printer settings"),
        icon: "gear",
        action: () => this.openPrinterSettings()
      },
      {
        label: this.t("Close"),
        icon: "x-lg",
        action: () => window.AppMageWindow?.control("close")
      }
    ]);

    this.root = this.el("main", "peripheral-app");
    this.workspaceHost.append(this.root);
    await this.refresh();
    this.pollTimer = setInterval(() => this.poll(), POLL_MS);
    this.pollTimer?.unref?.();
  }

  /** While the print system doesn't answer, the model asks again by itself, at its own pace. */
  poll() {
    if (globalThis.document?.visibilityState === "hidden" || this.model.isLoading || this.model.lastRefreshError) return null;
    return this.model.refresh().catch(() => {});   // the model shows it
  }

  actionButton(className, label, commandId, input) {
    const button = this.button(className, label, { commandId, input, onError: error => this.sayFailed(commandId, error) });
    button.dataset.focusKey = `${commandId.replace(/pause$|resume$/u, "")} ${Object.values(input)[0]}`;
    button.addEventListener?.("click", () => { this.actionError = null; });
    return button;
  }

  openPrinterSettings() {
    this.actionError = null;
    return this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "printers" })
      .then(result => { if (result?.success === false) throw new Error(String(result.error || "not opened")); })
      .catch(error => {
        this.log.warn("Settings could not be opened", { code: error?.code, error: error?.message });
        this.actionError = this.t("Couldn't open Settings");
        this.renderContent();
      });
  }

  async refresh() {
    return this.applicationContract.execute("print-queue.refresh").catch(() => {});
  }

  renderContent() {
    if (!this.root) return;
    const focusKey = globalThis.document?.activeElement?.dataset?.focusKey;
    this.drawContent();
    if (focusKey) [...(this.root.querySelectorAll?.("[data-focus-key]") || [])].find(item => item.dataset.focusKey === focusKey)?.focus();
  }

  drawContent() {
    this.releaseCommandBindings(this.root);
    this.root.replaceChildren();

    const printers = this.model.printers;
    const jobs = this.model.jobs;

    if (this.model.lastRefreshError) {
      const error = this.el("div", "peripheral-error");
      error.setAttribute("role", "alert");
      const known = printers.length || jobs.length;
      error.append(
        this.el("span", "", known
          ? this.t("The print system isn't answering. This list may be out of date. Trying again…")
          : this.t("The print system isn't answering, so your printers can't be shown. Trying again…")),
        this.button("peripheral-btn", this.t("Try again"), { commandId: "print-queue.refresh", input: {} })
      );
      this.root.append(error);
      if (!known) return;
    }

    if (this.actionError) {
      const failed = this.el("div", "peripheral-error", this.actionError);
      failed.setAttribute("role", "alert");
      this.root.append(failed);
    }

    // Printers Section
    const printerTitle = this.el("div", "peripheral-section-title", this.t("Printers"));
    const printerList = this.el("div", "peripheral-list");
    if (printers.length === 0) {
      const empty = this.el("p", "peripheral-empty", this.t("No printers discovered"));
      const add = this.button("peripheral-btn", this.t("Add a printer"), () => this.openPrinterSettings());
      add.style.cssText = "display:block;margin:0 auto 20px";
      printerList.append(empty, add);
    } else {
      for (const p of printers) {
        const row = this.el("div", "peripheral-row");
        const icon = this.el("i", "bi bi-printer fs-4 text-primary");
        const details = this.el("span");
        details.innerHTML = `<strong data-i18n-skip>${this.escapeHtml(p.name)}</strong><small>${p.isDefault ? `${this.t("Default")} · ` : ""}${this.escapeHtml(PRINTER_WORDS[p.status] ? this.t(PRINTER_WORDS[p.status]) : p.state)}</small>`;

        const actionBtn = this.actionButton("peripheral-btn", p.isPaused ? this.t("Resume") : this.t("Pause"),
          p.isPaused ? "print-queue.printer.resume" : "print-queue.printer.pause", { printer: p.name });
        actionBtn.dataset.printer = p.name;
        row.append(icon, details, actionBtn);
        printerList.append(row);
      }
    }
    this.root.append(printerTitle, printerList);

    // Jobs that still print, then those the print system has put away: only the first can be cancelled, only the others printed again.
    const waiting = jobs.filter(job => job.queueState !== "completed"), earlier = jobs.filter(job => job.queueState === "completed");
    this.root.append(this.el("div", "peripheral-section-title", this.t("Jobs")), this.jobList(waiting));
    if (earlier.length) this.root.append(this.el("div", "peripheral-section-title", this.t("Finished or cancelled")), this.jobList(earlier));
  }

  jobList(jobs) {
    const list = this.el("div", "peripheral-list");
    if (!jobs.length) list.append(this.el("p", "peripheral-empty", this.t("No print jobs")));
    for (const j of jobs) {
      const row = this.el("div", "peripheral-row"), details = this.el("span"), actions = this.el("div", "peripheral-actions");
      const done = j.queueState === "completed", printer = this.model.printers.find(item => item.name === j.printer);
      const waiting = !j.state || j.state === "waiting", trouble = j.reason || ["failed", "stopped"].includes(j.state);
      const state = waiting ? (done ? "" : this.t(printer?.isPaused ? "Waiting: the printer is paused" : JOB_WORDS.waiting)) : this.t(JOB_WORDS[j.state]);
      const number = this.t("Job {number}", { number: /\d+$/u.exec(j.id)?.[0] || j.id });
      const facts = [j.title && number, j.printer, j.owner, j.submitted && this.when(j.submitted)].filter(Boolean);
      const standing = [state, j.reason && this.t(REASON_WORDS[j.reason])].filter(Boolean).join(": ");
      details.innerHTML = `<strong data-i18n-skip>${this.escapeHtml(j.title || number)}</strong><small>${trouble ? `<span class="peripheral-trouble">${this.escapeHtml(standing)}</span>` : this.escapeHtml(standing)}${standing ? " · " : ""}${this.escapeHtml(facts.join(" · "))}</small>`;
      actions.append(done ? this.actionButton("peripheral-btn", this.t("Print again"), "print-queue.job.retry", { id: j.id })
        : this.actionButton("peripheral-btn text-danger", this.t("Cancel"), "print-queue.job.cancel", { id: j.id }));
      row.append(this.el("i", trouble ? "bi bi-exclamation-triangle fs-4 text-danger" : "bi bi-file-earmark fs-4"), details, actions);
      list.append(row);
    }
    return list;
  }

  /** The print system writes an English date; the person reads it in the format of Language & Region. */
  when(submitted) {
    const at = new Date(submitted);
    return Number.isNaN(at.getTime()) ? submitted : at.toLocaleString(sessionFormatsTag() || globalThis.translationManager?.currentLanguage || [], { dateStyle: "medium", timeStyle: "short" });
  }

  destroy() {
    clearInterval(this.pollTimer);
    this.model?.destroy();
    super.destroy();
  }
}

export default OsPrintQueueApp;
