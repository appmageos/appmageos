export class OsWindowManager {
  static get log() { return (typeof window !== "undefined" && window.Logger) ? new window.Logger("OsWindowManager") : console; }
  get log() { return OsWindowManager.log; }
  /**
   * Instantiates a new native layer-shell window managed under the main shell process.
   * @param {Object} config Window configuration
   */
  static createWindow(config) {
    if (window.webkit?.messageHandlers?.desktop) {
      window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({
        action: "create_window",
        ...config
      }));
    } else {
      this.log.warn("Native desktop message handler not found (running in mock mode).", config);
    }
  }

  /**
   * Configures properties of an existing window.
   * @param {string} id Unique identifier
   * @param {Object} properties Properties to configure
   */
  static configureWindow(id, properties) {
    if (window.webkit?.messageHandlers?.desktop) {
      window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({
        action: "configure_window",
        id,
        properties
      }));
    } else {
      this.log.warn("Native desktop message handler not found. Configure:", id, properties);
    }
  }

  /**
   * Sets the visibility of a window.
   */
  static setVisibility(id, visible) {
    this.configureWindow(id, { visible });
  }

  /**
   * Sets the keyboard focus grab mode of a window.
   * @param {string} id Unique identifier
   * @param {"exclusive"|"on-demand"|"none"} keyboardMode Focus mode
   */
  static setKeyboardMode(id, keyboardMode) {
    this.configureWindow(id, { keyboardMode });
  }

  /**
   * Destroys a window.
   * @param {string} id Unique identifier
   */
  static destroyWindow(id) {
    if (window.webkit?.messageHandlers?.desktop) {
      window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({
        action: "destroy_window",
        id
      }));
    } else {
      this.log.warn("Native desktop message handler not found. Destroy:", id);
    }
  }
}

