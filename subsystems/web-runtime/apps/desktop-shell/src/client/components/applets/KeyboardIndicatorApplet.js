import { KeyboardLayoutButton } from "@appmage/app-sdk/component";

// The active keyboard layout in the panel; a click goes to the next one. A system applet, placed before
// the status area in every style (OsDesktopPanel withSystemApplets); hidden with one layout.
export class KeyboardIndicatorApplet extends KeyboardLayoutButton {
  constructor(config = {}) {
    super({ ...config, buttonClass: "os-panel-button os-panel-keyboard" });
  }

  render() {
    const element = super.render();
    this.applyStyles("KeyboardIndicatorApplet-style", ".os-panel-keyboard { font-weight: 700; text-transform: uppercase; }");
    element.id = "panel-keyboard-indicator";
    return element;
  }
}
