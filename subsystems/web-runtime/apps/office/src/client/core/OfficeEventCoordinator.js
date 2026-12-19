export class OfficeEventCoordinator {
  constructor(controller) {
    this.controller = controller;
    this.boundStorageListener = this.handleStorageEvent.bind(this);
    this.boundDropListener = this.handleDropEvent.bind(this);
    this.boundDragOverListener = this.handleDragOver.bind(this);
  }

  start() {
    window.addEventListener("storage", this.boundStorageListener);
    window.addEventListener("dragover", this.boundDragOverListener);
    window.addEventListener("drop", this.boundDropListener);
  }

  stop() {
    window.removeEventListener("storage", this.boundStorageListener);
    window.removeEventListener("dragover", this.boundDragOverListener);
    window.removeEventListener("drop", this.boundDropListener);
  }

  handleDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }

  async handleDropEvent(e) {
    e.preventDefault();
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      for (const file of files) {
        // If file has a path property (WebKit desktop)
        const filePath = file.path || file.name;
        if (filePath) {
          await this.controller.openFile(filePath);
        }
      }
    }
  }

  handleStorageEvent(e) {
    // Inter-process open events or recent files broadcast
    if (e.key === "appmage.office.open-file" && e.newValue) {
      try {
        const payload = JSON.parse(e.newValue);
        if (payload.path) {
          void this.controller.openFile(payload.path);
        }
      } catch {}
    }
  }
}
