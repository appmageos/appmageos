import { appDialogs } from "@appmage/app-sdk/component";
import { contractError } from "@appmage/app-sdk";
import { isNewTabUrl } from "./BrowserTabLifecycle.js";

const LAST_FOLDER = "appmage.browser.saveAsFolder";
/** Longer than SAVE_DEADLINE in browser_save_page.rs, which ends the saving and answers. */
const SAVE_ANSWER_MS = 150_000;
/** A command ends after 30 seconds; the saving may go on until SAVE_DEADLINE. */
const COMMAND_ANSWER_MS = 22_000;
/** What WebKit can keep as a page of its own; anything else (a PDF, a picture) is a file and is downloaded. */
const PAGE_TYPES = ["text/html", "application/xhtml+xml"];

/** A disk takes names of 255 bytes; a letter can have 4, an emoji of several parts many more. */
const LONGEST_NAME = 200;
const MOST_LETTERS = 80;
function shorten(text) {
  const encoder = new TextEncoder();
  let kept = "", used = 0, letters = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    used += encoder.encode(segment).length;
    if (used > LONGEST_NAME || ++letters > MOST_LETTERS) break;
    kept += segment;
  }
  return kept;
}

/** A page title as a file name. */
export function pageFileName(title, url) {
  const host = () => { try { return new URL(url).hostname; } catch { return ""; } };
  // The two joiners belong to words in Tamil and Hindi, and to emoji.
  const name = String(title || "").replace(/(?![\u200C\u200D])[\p{Cc}\p{Cf}/\\:*?"<>|]+/gu, " ").replace(/\s+/gu, " ").replace(/^[. ]+/u, "").trim();
  return `${shorten(name || host() || "page").trim()}.mhtml`;
}

/** Save Link As, Save Image As and Save Page As: the person chooses the folder and the name (B-SAVE). */
export class BrowserSaveAs {
  constructor(app) {
    this.app = app;
    this.asking = new Set();
    this.declined = new Set();
  }

  /** The native side holds the download until `place` answers: only then is the file's name known. */
  link(tabId, uri) { this.app.bus.downloadUri(tabId, uri, { ask: true }); }

  /** The system's file dialog for this window. */
  dialog(props) {
    return {
      component: "resource_picker", lane: "modal",
      source: { appId: this.app.config.appId, windowInstanceId: new URLSearchParams(location.search).get("windowInstanceId"), coordinateSpace: "window" },
      anchor: { x: 0, y: 0, width: 0, height: 0 }, placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
      props: { kind: "file", ...props }
    };
  }

  /** Null when the dialog was cancelled. */
  async choose(suggestedName, { downloads = "", ...options } = {}) {
    const { app } = this;
    const folder = app.profileStorage.getItem(LAST_FOLDER) || app._getBrowserSettings().downloadsDir || downloads || await app.defaultPickerFolder();
    const handle = await app.transients.open(this.dialog({ mode: "save-file", path: folder, suggestedName, title: app.t("Save file"), ...options }));
    const result = await handle.closed;
    const path = result?.action === "confirm" ? result.payload?.path : null;
    if (!path?.startsWith("/")) return null;
    app.profileStorage.setItem(LAST_FOLDER, path.slice(0, path.lastIndexOf("/")) || "/");
    return path;
  }

  /** Where a held download goes; null when it is not to be saved. */
  async place({ id, filename, path: proposed = "" }) {
    this.asking.add(id);
    let path = null;
    try { path = await this.choose(filename, { downloads: proposed.slice(0, proposed.lastIndexOf("/")) }); }
    catch (error) { this.app.log.warn("The file dialog did not open", { message: error?.message }); }
    this.asking.delete(id);
    if (path) return path;
    this.declined.add(id);
    this.app.bus.cancelDownload(id);
    return null;
  }

  /** A download the person did not want after all leaves no entry in the list. */
  dropDeclined({ id, state }) {
    if (state !== "failed" || !this.declined.delete(id)) return false;
    this.app.downloadsComponent.removeDownload(id);
    return true;
  }

  /** The window goes away while its file dialog is open: nothing would ever answer those downloads. */
  close() { for (const id of this.asking) this.app.bus.cancelDownload(id); }

  /** False for a tab that shows a file, such as a PDF or a picture. */
  async isPage(tab) {
    const type = await this.app.bus.request("evaluate_js", { tabId: tab.id, script: "document.contentType" }, 2000).catch(() => null);
    return !type?.ok || PAGE_TYPES.includes(type.result);
  }

  /** The saved page stands in the list of downloads. */
  listed(path) {
    this.app.downloadsComponent.apply({ id: `page_${crypto.randomUUID()}`, state: "completed", progress: 1, filename: path.slice(path.lastIndexOf("/") + 1), path });
  }

  /** The same without the dialog, for the browser.page.save command (B-SAVE-3). */
  async pageTo(tab, filePath) {
    const { app } = this;
    if (!/\.(mhtml|html?)$/iu.test(filePath)) throw contractError("INVALID_COMMAND_INPUT", "filePath must end in .mhtml (with pictures) or .html (text only).");
    // The permission check reads ".." as text; the disk follows a link first and goes up from there. That could be another file.
    if (filePath.split("/").includes("..")) throw contractError("INVALID_COMMAND_INPUT", 'filePath must name the folder itself, without "..".');
    if (isNewTabUrl(tab.url)) throw contractError("NOT_A_PAGE", "This tab shows no web page yet.");
    if (!await this.isPage(tab)) throw contractError("NOT_A_PAGE", "This tab shows a file, such as a PDF or a picture, not a web page. The person saves it with Save Page As in the page's menu.");
    let path = filePath;
    if (path.startsWith("~/")) {
      const home = (await app.rpc("FileManagerRpc.getUserDirectories", {}))?.home;
      if (!home?.startsWith("/")) throw contractError("TARGET_NOT_READY", "The home folder is not known. Give the full path.");
      path = `${home.replace(/\/+$/u, "")}${path.slice(1)}`;
    }
    if (!path.startsWith("/")) throw contractError("INVALID_COMMAND_INPUT", "filePath must be a full path or start with ~/.");
    const answer = await app.bus.request("save_page", { tabId: tab.id, path }, COMMAND_ANSWER_MS);
    if (answer?.error?.code === "BROWSER_TIMEOUT") throw contractError("STILL_SAVING", "The page is not saved yet; the Browser goes on for up to two minutes. Look for the file then, before trying again.");
    if (!answer?.ok || !answer.saved) {
      app.log.warn("A page was not saved", { message: answer?.error?.message });
      throw contractError("SAVE_FAILED", "The page could not be saved. Check that the folder is there and can be written to.");
    }
    this.listed(path);
    return { tabId: tab.id, filePath: path, pictures: /\.mhtml$/iu.test(path) };
  }

  async page(tab) {
    const { app } = this;
    if (!await this.isPage(tab)) return this.link(tab.id, tab.url);
    const name = pageFileName(tab.title, tab.url);
    try {
      const path = await this.choose(name, {
        defaultExtension: ".mhtml", allowAllFiles: false,
        filterGroups: [{ label: app.t("Web page with pictures"), patterns: ["*.mhtml"] }, { label: app.t("Web page, text only"), patterns: ["*.html", "*.htm"] }]
      });
      if (!path) return;
      const answer = await app.bus.request("save_page", { tabId: tab.id, path }, SAVE_ANSWER_MS);
      if (answer?.error?.code === "BROWSER_TIMEOUT") return await appDialogs.alert("The page is still being saved. Look for it in the folder you chose in a few minutes.", { title: "Browser" });
      if (!answer?.ok || !answer.saved) throw new Error(answer?.error?.message || "The page was not saved");
      this.listed(path);
      await app._revealDownloads();
    } catch (error) {
      app.log.warn("A page was not saved", { message: error?.message });
      await appDialogs.alert("The page could not be saved. Choose another folder and try again.", { title: "Browser" });
    }
  }
}
