import { OsAppShellBase, command, state } from "@appmage/app-sdk";
import { PrintQueueModel } from "../PrintQueueModel.js";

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


export class OsPrintQueueApp extends OsAppShellBase {
  readQueueState = state({
    id: "print-queue.state",
    description: "Read current Print Queue state, destination and job count, selected printer, and loading status",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getState());

  readPrinters = state({
    id: "print-queue.printers",
    description: "List discovered CUPS printer destinations and their operational states",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getPrinters());

  readJobs = state({
    id: "print-queue.jobs",
    description: "List current CUPS print jobs across all queues",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getJobs());

  refreshQueue = command({
    id: "print-queue.refresh", risk: "local-write",
    description: "Refresh printer destinations and active print jobs from CUPS.",
    inputSchema: empty,
    verify: (_payload, result) => ({
          passed: Boolean(result?.refreshed),
          refreshed: true
        })
  }, async () => this.model.refresh());

  pausePrinter = command({
    id: "print-queue.printer.pause", risk: "local-write",
    description: "Pause a specified printer destination.",
    inputSchema: printerSchema,
    verify: (payload, result) => ({
          passed: Boolean(result?.isPaused),
          printer: payload.printer
        })
  }, async (payload) => this.model.pausePrinter(payload.printer));

  resumePrinter = command({
    id: "print-queue.printer.resume", risk: "local-write",
    description: "Resume a paused printer destination.",
    inputSchema: printerSchema,
    verify: (payload, result) => ({
          passed: result?.isPaused === false,
          printer: payload.printer
        })
  }, async (payload) => this.model.resumePrinter(payload.printer));

  cancelJob = command({
    id: "print-queue.job.cancel", risk: "local-write",
    description: "Cancel an active or pending print job by job ID.",
    inputSchema: jobSchema,
    verify: (payload, result) => ({
          passed: Boolean(result?.cancelled),
          id: payload.id
        })
  }, async (payload) => this.model.cancelJob(payload.id));

  retryJob = command({
    id: "print-queue.job.retry", risk: "local-write",
    description: "Restart or retry a retained print job by job ID.",
    inputSchema: jobSchema,
    verify: (payload, result) => ({
          passed: Boolean(result?.retried),
          id: payload.id
        })
  }, async (payload) => this.model.retryJob(payload.id));


  static styles = `${OsAppShellBase.styles}
    .peripheral-app{padding:24px;height:100%;overflow:auto;background:var(--bs-body-bg);color:var(--bs-body-color)}
    .peripheral-section-title{margin-top:16px;margin-bottom:8px;font-size:0.75rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--bs-secondary-color)}
    .peripheral-list{display:flex;flex-direction:column;border:1px solid var(--bs-border-color);border-radius:var(--os-radius-md);overflow:hidden;margin-bottom:16px;background:color-mix(in srgb, var(--os-scrim-color) 5%, transparent)}
    .peripheral-row{display:flex;align-items:center;gap:14px;padding:12px 16px;border-bottom:1px solid var(--bs-border-color-translucent)}
    .peripheral-row:last-child{border:0}
    .peripheral-row>span{flex:1;display:flex;flex-direction:column}
    .peripheral-row strong{font-size:0.875rem}
    .peripheral-row small{font-size:0.75rem;color:var(--bs-secondary-color)}
    .peripheral-actions{display:flex;gap:8px}
    .peripheral-btn{border:1px solid var(--bs-border-color);border-radius:var(--os-button-radius);padding:6px 12px;background:var(--bs-secondary-bg);color:inherit;font-size:0.75rem;font-weight:var(--os-button-weight);cursor:pointer;transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
    .peripheral-btn:hover{background:var(--os-hover-bg, rgba(127,127,127,0.15))}
    .peripheral-btn:disabled{opacity:0.5;cursor:not-allowed}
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
          if (!snapshot?.queries?.notCompleted?.ok && !snapshot?.queries?.completed?.ok) {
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
        action: () => this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "printers" })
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
  }

  async refresh() {
    return this.applicationContract.execute("print-queue.refresh").catch(() => {});
  }

  renderContent() {
    if (!this.root) return;
    this.releaseCommandBindings(this.root);
    this.root.replaceChildren();

    const printers = this.model.printers;
    const jobs = this.model.jobs;

    if (this.model.lastRefreshError) {
      const error = this.el("p", "peripheral-error");
      error.setAttribute("role", "alert");
      error.textContent = this.t("Unable to refresh print queue. Previous data may be stale.");
      this.root.append(error);
    }

    // Printers Section
    const printerTitle = this.el("div", "peripheral-section-title", this.t("Printers"));
    const printerList = this.el("div", "peripheral-list");
    if (printers.length === 0) {
      const empty = this.el("p", "peripheral-empty", this.t("No printers discovered"));
      printerList.append(empty);
    } else {
      for (const p of printers) {
        const row = this.el("div", "peripheral-row");
        const icon = this.el("i", "bi bi-printer fs-4 text-primary");
        const details = this.el("span");
        details.innerHTML = `<strong>${this.escapeHtml(p.name)}</strong><small>${p.isDefault ? `${this.t("Default")} · ` : ""}${this.escapeHtml(p.state)}</small>`;

        const actionBtn = this.button(
          "peripheral-btn",
          p.isPaused ? this.t("Resume") : this.t("Pause"),
          {
            commandId: p.isPaused ? "print-queue.printer.resume" : "print-queue.printer.pause",
            input: { printer: p.name }
          }
        );
        actionBtn.dataset.printer = p.name;
        row.append(icon, details, actionBtn);
        printerList.append(row);
      }
    }
    this.root.append(printerTitle, printerList);

    // Jobs Section
    const jobsTitle = this.el("div", "peripheral-section-title", this.t("Jobs"));
    const jobsList = this.el("div", "peripheral-list");
    if (jobs.length === 0) {
      const empty = this.el("p", "peripheral-empty", this.t("No print jobs"));
      jobsList.append(empty);
    } else {
      for (const j of jobs) {
        const row = this.el("div", "peripheral-row");
        const icon = this.el("i", "bi bi-file-earmark fs-4");
        const details = this.el("span");
        details.innerHTML = `<strong>${this.escapeHtml(j.id)}</strong><small>${this.escapeHtml(j.owner || "")}${j.submitted ? ` · ${this.escapeHtml(j.submitted)}` : ""}</small>`;

        const actions = this.el("div", "peripheral-actions");
        const retryBtn = this.button("peripheral-btn", this.t("Retry"), {
          commandId: "print-queue.job.retry",
          input: { id: j.id }
        });
        const cancelBtn = this.button("peripheral-btn text-danger", this.t("Cancel"), {
          commandId: "print-queue.job.cancel",
          input: { id: j.id }
        });
        actions.append(retryBtn, cancelBtn);
        row.append(icon, details, actions);
        jobsList.append(row);
      }
    }
    this.root.append(jobsTitle, jobsList);
  }

  destroy() {
    this.model?.destroy();
    super.destroy();
  }
}

export default OsPrintQueueApp;
