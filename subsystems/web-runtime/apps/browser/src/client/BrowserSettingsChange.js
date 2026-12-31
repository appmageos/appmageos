import { contractError } from "@appmage/app-sdk";
import { OsBrowserSettingsStore, addressOf } from "./OsBrowserSettingsStore.js";

/** Said to the person under the Settings that were not saved. */
export const SETTINGS_PROBLEMS = {
  HOMEPAGE: "The homepage must be a web address, for example https://example.com.",
  SEARCH_ADDRESS: "The search address must be a web address that ends where the words go, for example https://example.com/search?q=.",
  FOLDER: "The downloads folder is not there. Choose a folder that exists.",
  OTHER: "The settings could not be saved. Try again.",
};
const invalid = (problem, message) => Object.assign(contractError("INVALID_COMMAND_INPUT", message), { problem });
const between = (value, low, high) => Number.isFinite(value) && value >= low && value <= high;

/** Checks and applies a change of the Browser's settings: the Save button of the Settings panel and browser.settings.set. */
export class BrowserSettingsChange {
  constructor(app) { this.app = app; }

  async apply(patch) {
    const change = await this.checked(patch);
    return this.app._setBrowserSettings(change);
  }

  async checked(patch) {
    const change = Object.fromEntries(Object.entries(patch).filter(([name, value]) => value !== undefined && Object.hasOwn(OsBrowserSettingsStore.DEFAULTS, name)));
    if ("homepage" in change) {
      change.homepage = change.homepage.trim() ? addressOf(change.homepage) : "about:newtab";
      if (!/^(?:https?:\/\/|file:\/\/|about:(?:newtab|blank)$)/iu.test(change.homepage)) throw invalid("HOMEPAGE", "homepage must be a web address, or about:newtab for the new tab page.");
    }
    if (change.searchEngine !== undefined && !Object.hasOwn(OsBrowserSettingsStore.SEARCH_ENGINES, change.searchEngine)) throw invalid("OTHER", "searchEngine must be google, duckduckgo, bing or custom.");
    if ("searchEngineCustomUrl" in change) change.searchEngineCustomUrl = change.searchEngineCustomUrl.trim();
    const after = { ...this.app._getBrowserSettings(), ...change };
    if (after.searchEngine === "custom" && ("searchEngine" in change || "searchEngineCustomUrl" in change)) {
      let address;
      try { address = new URL(after.searchEngineCustomUrl); } catch { /* said below */ }
      if (!/^https?:$/u.test(address?.protocol ?? "")) throw invalid("SEARCH_ADDRESS", "searchEngine custom needs searchEngineCustomUrl: a full web address the words are added to, such as https://example.com/search?q=.");
    }
    if ("downloadsDir" in change) change.downloadsDir = await this.#folder(change.downloadsDir.trim());
    if ("defaultZoom" in change && !between(change.defaultZoom, 0.5, 2)) throw invalid("OTHER", "defaultZoom must be between 0.5 and 2.");
    if ("discardIdleMinutes" in change && !between(change.discardIdleMinutes, 1, 1440)) throw invalid("OTHER", "discardIdleMinutes must be between 1 and 1440.");
    return change;
  }

  /** The full path of a folder that is there; "" stands for the person's Downloads folder. */
  async #folder(given) {
    if (!given) return "";
    const { app } = this;
    let path = given;
    if (path === "~" || path.startsWith("~/")) {
      const home = (await app.rpc("FileManagerRpc.getUserDirectories", {}).catch(() => null))?.home;
      path = home?.startsWith("/") ? `${home.replace(/\/+$/u, "")}${path.slice(1)}` : "";
    }
    const there = path.startsWith("/") ? await app.rpc("FileManagerRpc.getFileMetadata", { filePath: path }).catch(() => null) : null;
    if (!there?.isDirectory) throw invalid("FOLDER", "downloadsDir must be a folder that exists, as a full path or starting with ~/. Empty means the Downloads folder.");
    return path;
  }
}
