// A panel applet a person (or the Assistant) wrote, placed with UserExtensionRpc.place.
// Its markup runs in a sandboxed iframe (ExtensionFrame.js): no desktop access, no network.
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { createExtensionFrame, extensionId } from "../extensions/ExtensionFrame.js";

export class ExtensionApplet extends DesktopComponentBase {
  static styles = `
    .os-extension-applet{display:inline-flex;align-items:center;justify-content:center;block-size:32px;min-inline-size:24px;max-inline-size:240px;border-radius:var(--os-radius-sm);overflow:hidden}
    .os-extension-applet .os-extension-error{color:var(--os-text-muted);font-size:var(--os-text-xs);padding-inline:6px}
  `;

  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.appletId = config.appletId;
  }

  async render() {
    this.element = this.el("div", "os-extension-applet");
    this.element.dataset.appletId = this.appletId;
    this.show().catch(() => {});
    return this.element;
  }

  async show() {
    const id = extensionId(this.appletId);
    try {
      const { frame, extension, loaded } = await createExtensionFrame(this.rpc.bind(this), id, {});
      this.element.style.inlineSize = `${Math.min(240, Math.max(24, Math.round(extension?.size?.w || 32)))}px`;
      this.element.replaceChildren(frame);
      await loaded;
      this.element.dataset.loaded = "true";
    } catch (error) {
      this.log.warn(`Applet extension ${id} could not be shown: ${error?.message || error}`);
      const note = this.el("span", "os-extension-error");
      note.textContent = "!";
      note.title = `${id}: ${error?.message || error}`;
      this.element.replaceChildren(note);
    }
  }

  update() {}
}
