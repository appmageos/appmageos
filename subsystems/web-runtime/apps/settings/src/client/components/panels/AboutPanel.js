import { escapeHtml } from "@appmage/app-sdk";
export default class AboutPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("AboutPanel") : (window.Logger ? new window.Logger("AboutPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "about";
  static label = "About";
  static icon = "bi bi-info-circle-fill";
  static position = 200;
  static adminOnly = false;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    let sysInfo = {};
    try {
      sysInfo = await shell.rpc("SystemRpc.getSystemInfo") || {};
    } catch (err) {
      this.log.warn("Failed to fetch system info:", err);
    }

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="System Information">${shell.t("System Information")}</h3>
        <div style="display: flex; flex-direction: column; gap: 10px; margin-top: 8px;">
          <div style="display: flex; align-items: center; gap: 16px; border-bottom: 1px solid var(--os-border-color, var(--bs-border-color)); padding-bottom: 16px;">
            <i class="bi bi-cpu" style="font-size: calc(var(--os-text-base) * 2.286); color: var(--os-accent, var(--bs-primary));"></i>
            <div>
              <div style="font-size: var(--os-text-md); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));">${shell.escapeHtml(sysInfo.prettyName || sysInfo.osName || "AppMageOS")}</div>
              <div style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));"><span data-i18n="Version">${shell.t("Version")}</span> ${shell.escapeHtml(sysInfo.osVersion || "Rolling")} (${shell.escapeHtml(sysInfo.arch || "x86_64")})</div>
            </div>
          </div>
          <div class="settings-row"><span data-i18n="Device Hostname">${shell.t("Device Hostname")}</span><span style="font-weight: 600;">${shell.escapeHtml(sysInfo.hostname || "localhost")}</span></div>
          <div class="settings-row"><span data-i18n="Host Model">${shell.t("Host Model")}</span><span style="font-weight: 600;">${shell.escapeHtml(sysInfo.hostModel || "Generic Computer")}</span></div>
          <div class="settings-row"><span data-i18n="Processor">${shell.t("Processor")}</span><span style="font-weight: 600;">${shell.escapeHtml(sysInfo.cpuModel || "Processor")}${escapeHtml(sysInfo.cpuCores ? ` (${sysInfo.cpuCores} cores)` : '')}</span></div>
          <div class="settings-row"><span data-i18n="System Memory">${shell.t("System Memory")}</span><span style="font-weight: 600;">${shell.escapeHtml(sysInfo.totalRam || "RAM")}</span></div>
          <div class="settings-row"><span data-i18n="Graphics Renderer">${shell.t("Graphics Renderer")}</span><span style="font-weight: 600;">${shell.escapeHtml(sysInfo.renderer || "Hardware Renderer")}</span></div>
          <div class="settings-row"><span data-i18n="Kernel Version">${shell.t("Kernel Version")}</span><span style="font-weight: 600;">Linux ${shell.escapeHtml(sysInfo.kernelVersion || "6.x")}</span></div>
          <div class="settings-row"><span data-i18n="OS Architecture">${shell.t("OS Architecture")}</span><span style="font-weight: 600;">${shell.escapeHtml(sysInfo.arch || "x86_64")}</span></div>
        </div>
      </div>
      <div class="settings-group glass" style="margin-top: 16px;">
        <div class="settings-row">
          <span><span data-i18n="Welcome tour">${shell.t("Welcome tour")}</span><br><small style="color: var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="A short guided tour with Spark. It points at the real controls (search, the dock and tray, Quick Settings, the Assistant, Settings and the App Center) so you can try each one, and helps you turn on the wake word.">${shell.t("A short guided tour with Spark. It points at the real controls (search, the dock and tray, Quick Settings, the Assistant, Settings and the App Center) so you can try each one, and helps you turn on the wake word.")}</small></span>
          <span style="display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end;">
            <button type="button" class="btn btn-sm btn-outline-secondary" id="about-resume-tour" hidden data-i18n="Continue the tour">${shell.t("Continue the tour")}</button>
            <button type="button" class="btn btn-sm btn-primary" id="about-start-tour" data-i18n="Take the tour">${shell.t("Take the tour")}</button>
          </span>
        </div>
      </div>
      <div class="settings-group glass" style="margin-top: 16px; text-align: center; padding: 24px;">
        <i class="bi bi-shield-fill-check" style="font-size: calc(var(--os-text-base) * 2.857); color: var(--bs-success); display: block; margin-bottom: 12px;"></i>
        <div style="font-weight: 700; font-size: calc(var(--os-text-base) * 1.071); color: var(--os-text-primary, var(--bs-heading-color));" data-i18n="AppMageOS Immutable Core">${shell.t("AppMageOS Immutable Core")}</div>
        <p style="font-size: var(--os-text-sm); color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 8px 0 0;" data-i18n="This device is running from an atomic, read-only EROFS root filesystem ensuring stability, security, and reproducibility.">${shell.t("This device is running from an atomic, read-only EROFS root filesystem ensuring stability, security, and reproducibility.")}</p>
      </div>
    `;
  }

  // The welcome tour again, on request (it shows on the desktop, over every window):
  // from the start, or from the step an unfinished tour stopped at.
  async bindEvents(shell, container) {
    const start = container.querySelector("#about-start-tour");
    const resume = container.querySelector("#about-resume-tour");
    const run = async (button, params) => {
      button.disabled = true;
      try {
        await shell.rpc("DesktopWindowRpc.startWelcomeTour", params);
      } catch (err) {
        this.log.warn("Welcome tour did not start", { error: err?.message });
      } finally {
        button.disabled = false;
      }
    };
    start?.addEventListener("click", () => run(start, {}));
    resume?.addEventListener("click", () => run(resume, { resume: true }));
    try {
      const state = await shell.rpc("DesktopWindowRpc.getWelcomeTourState", {});
      if (resume && state?.canResume) {
        resume.hidden = false;
        // The step as the tour card counts it (the steps this person sees), not the stored index.
        const n = Number.isInteger(state.position) ? state.position + 1 : state.step + 1;
        resume.title = this.t("Step {n} of {count}", { n, count: state.shown || state.count });
      }
    } catch (err) {
      this.log.warn("Welcome tour state not read", { error: err?.message });
    }
  }
  async save(shell) { return { success: true }; }
}
