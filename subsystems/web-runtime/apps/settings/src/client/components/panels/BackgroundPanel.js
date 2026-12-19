import { BackgroundSelector } from "./helpers/BackgroundSelector.js";

export default class BackgroundPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("BackgroundPanel") : (window.Logger ? new window.Logger("BackgroundPanel") : console));
  }

  static id = "background";
  static label = "Desktop Background";
  static icon = "bi bi-image-fill";
  static position = 20;
  static adminOnly = false;
  static immediate = false;

  constructor() {
    this.selector = new BackgroundSelector({ target: "desktop" });
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    // Both reads at once: the panel paints after the slower one, not after both in turn.
    const [wallpapers, listed] = await Promise.all([
      shell.rpc("WallpaperRpc.getWallpapers").catch((e) => { this.log.warn("Failed to query wallpaper config:", e); return null; }),
      // The styles' own pictures, the active style's first (themes spec §4).
      shell.rpc("ThemeRpc.listWallpaperSets").catch((e) => { this.log.warn("Failed to list the styles' wallpapers:", e); return null; }),
    ]);
    if (wallpapers?.desktopConfig) {
      shell.settings.desktopBackground = wallpapers.desktopConfig;
    }
    if (!shell.settings.desktopBackground) {
      // The default: dynamic, following the style (themes spec §4.1).
      shell.settings.desktopBackground = { type: "dynamic", value: "", dynamicConfig: { source: "theme" } };
    }
    const sets = listed?.sets || [];

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Desktop Wallpaper & Background">${shell.t("Desktop Wallpaper & Background")}</h3>
        <div id="desktop-bg-selector-mount"></div>
      </div>
    `;

    const mount = container.querySelector("#desktop-bg-selector-mount");
    if (mount) {
      this.selector.render(shell, mount, shell.settings.desktopBackground, { sets, follow: wallpapers?.desktopFollow || null });
    }
  }

  async bindEvents(shell, container) {
    // Event binding is handled during BackgroundSelector.render()
  }

  async save(shell) {
    if (shell.settings.desktopBackground) {
      await shell.rpc("WallpaperRpc.saveBackgroundSettings", {
        target: "desktop",
        config: shell.settings.desktopBackground
      });
      // No desktop reload: WallpaperService tells the desktop (desktop-wallpaper-changed), which
      // fades to the new picture once it is decoded (themes spec §4.1). A reload repainted the
      // whole desktop on every change.
    }
    return { success: true };
  }
}
