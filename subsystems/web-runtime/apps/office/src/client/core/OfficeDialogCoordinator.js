export class OfficeDialogCoordinator {
  constructor(controller) {
    this.controller = controller;
  }

  get shellBase() {
    return this.controller.shellApp;
  }

  async showUnsavedChangesDialog(filename) {
    const title = this.shellBase?.t?.("Unsaved Changes") || "Unsaved Changes";
    const msg = `${filename} has unsaved changes. Do you want to save before closing?`;
    
    if (this.shellBase?.showDialog) {
      const res = await this.shellBase.showDialog("choice", msg, {
        title,
        isDestructive: true,
        actions: [
          { id: "cancel", value: "cancel", label: this.shellBase.t("Cancel") },
          { id: "discard", value: "discard", label: this.shellBase.t("Don't Save"), tone: "danger" },
          { id: "save", value: "save", label: this.shellBase.t("Save"), primary: true }
        ]
      });
      return res?.action || res?.value || "cancel";
    }
    return "cancel";
  }

  async showExternalChangeDialog(filename) {
    const title = this.shellBase?.t?.("File Changed Externally") || "File Changed Externally";
    const msg = `${filename} was modified outside of AppMage Office. What would you like to do?`;

    if (this.shellBase?.showDialog) {
      const res = await this.shellBase.showDialog("choice", msg, {
        title,
        actions: [
          { id: "cancel", value: "cancel", label: this.shellBase.t("Cancel") },
          { id: "saveCopy", value: "saveCopy", label: this.shellBase.t("Save a Copy") },
          { id: "overwrite", value: "overwrite", label: this.shellBase.t("Overwrite"), tone: "danger" },
          { id: "reload", value: "reload", label: this.shellBase.t("Reload File"), primary: true }
        ]
      });
      return res?.action || res?.value || "cancel";
    }
    return "cancel";
  }

  async showSaveFailureDialog(filename, errorMsg) {
    const title = this.shellBase?.t?.("Save Failed") || "Save Failed";
    const msg = `Could not save ${filename}: ${errorMsg || "Filesystem error"}.\n\nYour changes are safely preserved in crash recovery.`;

    if (this.shellBase?.showDialog) {
      const res = await this.shellBase.showDialog("choice", msg, {
        title,
        isDestructive: true,
        actions: [
          { id: "cancel", value: "cancel", label: this.shellBase.t("Cancel") },
          { id: "saveAs", value: "saveAs", label: this.shellBase.t("Save a Copy…"), primary: true }
        ]
      });
      return res?.action || res?.value || "cancel";
    }
    return "cancel";
  }

  async showCompatibilityWarningDialog(format, unsupportedFeature) {
    const title = this.shellBase?.t?.("Format Compatibility") || "Format Compatibility";
    const msg = `This document contains features (${unsupportedFeature}) that cannot be completely stored in ${format.toUpperCase()}.\n\nDo you want to proceed?`;

    if (this.shellBase?.showDialog) {
      const res = await this.shellBase.showDialog("choice", msg, {
        title,
        actions: [
          { id: "cancel", value: "cancel", label: this.shellBase.t("Cancel") },
          { id: "proceed", value: "proceed", label: this.shellBase.t("Proceed"), primary: true }
        ]
      });
      return res?.action === "proceed" || res?.value === "proceed";
    }
    return true;
  }

  async showMessage(title, message, isError = false) {
    if (this.shellBase?.showDialog) {
      await this.shellBase.showDialog(isError ? "error" : "info", message, {
        title,
        actions: [{ id: "ok", value: "ok", label: this.shellBase.t("OK"), primary: true }]
      });
    }
  }
}
