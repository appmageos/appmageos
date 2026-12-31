import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";


export class MachinesCreateBoxDialog extends DesktopComponentBase {
  constructor(config) {
    super(config);
    this.host = config.app;
    this.container = config.container;
    this.environments = this.host.environments;
    this.workloads = this.host.workloads;
    this.defaultWorkloadId = config.defaultWorkloadId;
  }

  render() {
    const text = key => escapeHtml(this.host.t(key));
    this.container.innerHTML = `
      <form class="machines-modal machines-box-create">
        <div class="machines-modal-header">
          <strong><i class="bi bi-box-seam"></i> ${text("New Box")}</strong>
          <button type="button" data-action="close" class="machines-mini-btn" aria-label="${text("Close")}"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="machines-modal-body">
        <label>${text("Distribution")}
        <select name="profile" aria-label="${text("Distribution")}">
          <option value="ubuntu" data-i18n-skip>Ubuntu 24.04</option>
          <option value="arch" data-i18n-skip>Arch Linux</option>
          <option value="android" data-i18n-skip>Android</option>
          <option value="wine" data-i18n-skip>Windows (Wine)</option>
        </select></label>
        <label>${text("Workload")}
          <select name="workload"><option value="">${text("Default")}</option></select>
        </label>
        <label>${text("Network")}
          <select name="network">
            <option value="on">${text("On")}</option>
            <option value="off">${text("Off")}</option>
          </select>
        </label>
        <label hidden>${text("Android image")}
          <select name="variant">
            <option value="">${text("Default")}</option>
            <option value="vanilla" data-i18n-skip>Vanilla</option>
            <option value="gapps" data-i18n-skip>GApps</option>
          </select>
        </label>
        <label>${text("Read-only project for all apps")}
          <select name="project"><option value="">${text("None")}</option></select>
        </label>
        <small data-default-access>${text("Default Linux Boxes share Display with all their apps. Named Boxes start with Display off.")}</small>
        <label data-share-defaults><input name="shareDefaults" type="checkbox" checked /> ${text("Let all apps edit files in Documents, Downloads, Music, Pictures, Videos and Projects when available.")}</label>
        <label>${text("Box name")}<input name="boxName" maxlength="48" pattern="[a-z][a-z0-9\\-]{0,47}" placeholder="${text("Box name")}" aria-label="${text("Box name")}" /></label>
        <button type="button" name="recover" class="machines-btn machines-btn-secondary"><i class="bi bi-arrow-counterclockwise"></i> ${text("Restore Box home")}</button>
        <label hidden>${text("Scanned Box homes")}
          <select name="restore"><option value="">${text("None")}</option></select>
        </label>
        <span role="status" hidden></span>
        </div>
        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${text("Cancel")}</button>
          <button class="machines-btn machines-btn-primary action-submit" type="submit"><i class="bi bi-plus-lg"></i> ${text("Create")}</button>
        </div>
      </form>`;
    const section = this.container;
    for (const close of section.querySelectorAll('[data-action="close"]')) close.onclick = () => section.remove();
    for (const label of section.querySelectorAll("label")) label.classList.add("machines-form-label");
    const picker = section.querySelector('select[name="project"]');
    const workload = section.querySelector('select[name="workload"]');
    const workloadLabel = item => {
      const env = this.environments.find(env => env.id === item.environmentId);
      return [env?.name, item.name].filter(Boolean).join(" / ");
    };
    for (const item of this.workloads) workload.add(new Option(workloadLabel(item), item.id));
    workload.value = this.defaultWorkloadId || "";
    for (const select of section.querySelectorAll("select")) select.classList.add("machines-form-select");
    const nameField = section.querySelector('input[name="boxName"]');
    nameField.classList.add("machines-form-input");
    const profile = section.querySelector('select[name="profile"]');
    const network = section.querySelector('select[name="network"]');
    const variant = section.querySelector('select[name="variant"]');
    const recover = section.querySelector('[name="recover"]');
    const restore = section.querySelector('[name="restore"]');
    const feedback = section.querySelector('[role="status"]');
    recover.onclick = async () => {
      recover.disabled = true;
      feedback.hidden = true;
      try {
        const available = await this.host.runCommand("machines.box.recoveries", {});
        if (!Array.isArray(available)) return;
        const matches = available.filter(item => item.profile === profile.value);
        restore.length = 1;
        for (const item of matches) {
          const date = new Date(item.restoredAt).toLocaleString();
          restore.add(new Option(item.profile + " · " + item.key.split("/")[1].slice(0, 8) + " · " + date, item.key));
        }
        restore.parentElement.hidden = !matches.length;
        if (!matches.length) {
          feedback.textContent = this.host.t("No scanned homes for this profile. Stage and scan a backup in Settings.");
          feedback.hidden = false;
        } else restore.focus();
        restore.onchange();
      } catch (error) {
        this.host.log?.warn("The backups of Box homes could not be read", { error: error.message });
        feedback.textContent = this.host.refusal(error, "The backups could not be read. Try again.");
        feedback.hidden = false;
      } finally { recover.disabled = false; }
    };
    restore.onchange = () => {
      if (restore.value) picker.value = "";
      picker.disabled = Boolean(restore.value) || profile.value === "android";
      picker.onchange();
    };
    const sharing = section.querySelector("[data-share-defaults]");
    nameField.oninput = () => {
      const name = nameField.value.trim();
      sharing.hidden = profile.value === "android" || Boolean(name && name !== profile.value);
    };
    profile.onchange = () => {
      restore.value = "";
      restore.parentElement.hidden = true;
      feedback.hidden = true;
      recover.hidden = profile.value === "android";
      network.parentElement.hidden = profile.value === "android";
      variant.parentElement.hidden = profile.value !== "android";
      const fixed = ["android", "wine"].includes(profile.value);
      section.querySelector("[data-default-access]").hidden = fixed;
      nameField.parentElement.hidden = fixed;
      picker.parentElement.hidden = profile.value === "android";
      nameField.disabled = fixed;
      picker.disabled = profile.value === "android";
      if (fixed) { picker.value = ""; nameField.value = ""; nameField.required = false; }
      nameField.oninput();
    };
    picker.onchange = () => { nameField.required = !nameField.disabled && Boolean(picker.value); };
    this.host.rpc("ProjectsRpc.workspaceList", {}).then(result => {
      for (const project of result?.data?.projects || []) {
        if (project.kind === "managed") picker.add(new Option(project.title + " (" + project.id + ")", project.id));
      }
    }).catch(error => this.host.log.warn("Unable to list managed projects", error));
    section.querySelector("form").onsubmit = async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const name = form.elements.boxName.value.trim();
      const submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      try {
        const result = await this.host.runCommand("machines.box.create", { profile: form.elements.profile.value, ...(network.parentElement.hidden ? {} : { network: network.value }), ...(!sharing.hidden && !form.elements.shareDefaults.checked ? { folders: [] } : {}), ...(restore.value ? { restore: restore.value } : {}), ...(workload.value ? { workloadId: workload.value } : {}), ...(profile.value === "android" && variant.value ? { variant: variant.value } : {}), ...(picker.value ? { project: picker.value } : {}), ...(name ? { name } : {}) });
        if (result?.taskId) {
          this.container.remove();
          if (workload.value) await this.host.drillIntoWorkload(workload.value);
          else await this.host.openBoxes(false);
        }
      }
      finally { submit.disabled = false; }
    };
  }
}
