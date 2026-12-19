import fs from "node:fs";
import { access, readFile, writeFile, mkdir } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import path from "path";
import { FORMAT_CATEGORIES } from "./PosixLocale.js";

/** environment.d/10-locale.conf: the language, and the regional formats when the person chose them. */
export function localeEnvironmentFile(env) {
  const lang = env.LANG || "en_US.UTF-8";
  const formats = env.LC_TIME ? FORMAT_CATEGORIES.map((category) => `${category}=${env[category]}\n`).join("") : "";
  return `LANG=${lang}\nLANGUAGE=${env.LANGUAGE || "en"}\nLC_MESSAGES=${lang}\n${formats}`;
}

const formatsAssignments = (env, quote) => (env.LC_TIME ? FORMAT_CATEGORIES.map((category) => ` ${category}=${quote(env[category])}`).join("") : "");

export default class NativePreferences {
  constructor(service) {
    this.service = service;
    this.boundSettingsNames = ["appearance", "locale", "regional"];
  }

  async onInitialize() {
    this.repairLocale().catch((error) => this.service.log?.warn?.("NativePreferences: locale repair failed", { error: error?.message }));
  }

  /**
   * A session from an older release has LANG set to a bare UI code ("en"), which C programs
   * (speech-dispatcher, so the screen reader) reject. Rewrite it once at startup if it is wrong.
   */
  async repairLocale() {
    let user;
    try {
      user = this.service.identity.requireCurrentUser();
    } catch {
      return false;
    }
    this.service._availableLocales?.();
    await new Promise((resolve) => setTimeout(resolve, 1500).unref?.());
    const env = this.service.getNativeEnvironmentForUser(user);
    const current = await readFile(path.join(user.home, ".config", "environment.d", "10-locale.conf"), "utf8").catch(() => "");
    if (current.includes(`LANG=${env.LANG}\n`)) return false;
    await this.applyForUser(user);
    return true;
  }

  async onSettingsChanged(_settings, { user } = {}) {
    if (!user) return;
    await this.applyForUser(user);
  }

  async applyForUser(user) {
    const env = this.service.getNativeEnvironmentForUser(user);
    const appearance = this.service.getSettingsForUserCached("appearance", user);
    
    const isDark = env.APPMAGE_THEME === "dark";
    const mode = isDark ? "prefer-dark" : "prefer-light";
    const gtkTheme = isDark 
      ? (appearance.gtkThemeDark || "Adwaita-dark") 
      : (appearance.gtkThemeLight || "Adwaita");
      
    const uiFamily = String(appearance.uiFont || "Noto Sans").split(",")[0].replace(/["']/g, "").trim();
    const monoFamily = String(appearance.terminalFont || "JetBrains Mono").split(",")[0].replace(/["']/g, "").trim();
    const uiSize = Math.max(11, Math.min(22, Number(appearance.uiFontSize) || 14));
    const terminalSize = Math.max(9, Math.min(28, Number(appearance.terminalFontSize) || 13));
    const animations = appearance.reducedMotion ? "false" : "true";

    const processService = await this.service.appServer.getService("OSProcessService");
    const lang = env.LANG || "en_US.UTF-8";
    const language = env.LANGUAGE || "en";
    const envFileDir = path.join(user.home, ".config", "environment.d");
    const envFilePath = path.join(envFileDir, "10-locale.conf");
    
    try {
      if (!(await access(envFileDir).then(() => true, () => false))) {
        await mkdir(envFileDir, { recursive: true });
        this.service.chownToUser(envFileDir, user);
      }
      await writeFile(envFilePath, localeEnvironmentFile(env), "utf8");
      this.service.chownToUser(envFilePath, user);
    } catch (err) {
      this.service.log.error("Failed to write user locale environment.d:", err);
    }

    await processService.runUserCommand(
      [
        `systemctl --user set-environment LANG=${this.shellQuote(lang)} LANGUAGE=${this.shellQuote(language)} LC_MESSAGES=${this.shellQuote(lang)}${formatsAssignments(env, this.shellQuote)}`,
        // Formats no longer set here: the system's own (/etc/locale.conf) apply again.
        ...(env.LC_TIME ? [] : [`systemctl --user unset-environment ${FORMAT_CATEGORIES.join(" ")}`]),
        `gsettings set org.gnome.desktop.interface color-scheme ${this.shellQuote(mode)}`,
        `gsettings set org.gnome.desktop.interface gtk-theme ${this.shellQuote(gtkTheme)}`,
        `gsettings set org.gnome.desktop.interface icon-theme ${this.shellQuote(appearance.iconTheme || "Adwaita")}`,
        `gsettings set org.gnome.desktop.interface cursor-theme ${this.shellQuote(appearance.cursorTheme || "Adwaita")}`,
        `gsettings set org.gnome.desktop.interface font-name ${this.shellQuote(`${uiFamily} ${uiSize}`)}`,
        `gsettings set org.gnome.desktop.interface monospace-font-name ${this.shellQuote(`${monoFamily} ${terminalSize}`)}`,
        `gsettings set org.gnome.desktop.interface enable-animations ${animations}`
      ].join("; "),
      { user }
    );
  }


  shellQuote(value) {
    return `'${String(value).replace(/'/g, "'\\''")}'`;
  }
}
