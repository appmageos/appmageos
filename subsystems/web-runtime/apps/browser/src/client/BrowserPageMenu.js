import { appDialogs } from "@appmage/app-sdk/component";
import { BrowserSpelling } from "./BrowserSpelling.js";
import { isAppLink, openAppLink } from "./BrowserAppLinks.js";

/** The marked text: of a text field, else of the page. A password is never read. Runs in the tab's private world. */
const SELECTED_TEXT = `(() => {
  const field = document.activeElement;
  try {
    if (field?.type !== "password" && typeof field?.selectionStart === "number") {
      const marked = field.value.slice(field.selectionStart, field.selectionEnd);
      if (marked) return marked.slice(0, 1000);
    }
  } catch { /* a field without a text selection */ }
  return String(getSelection() || "").slice(0, 1000);
})()`;
const SHOWN = 30;

/** A picture without a size of its own (some SVG files) is drawn this wide. */
const NO_SIZE = 512;

/** Any picture the Browser can show, as PNG data: what other programs can paste. */
async function pngData(source) {
  const image = new Image();
  image.src = source;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth || NO_SIZE;
  canvas.height = image.naturalHeight || NO_SIZE;
  canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png").split(",")[1];
}

/** The menu of a right-click on a page: what can be done with the link, picture, text or page under the pointer. */
export class BrowserPageMenu {
  constructor(app, { toPng = pngData } = {}) {
    this.app = app;
    this.toPng = toPng;
    this.spelling = new BrowserSpelling(app);
  }

  async open(detail = {}) {
    const { app } = this;
    const tab = app.tabs.find(item => item.id === detail.tabId);
    if (!tab) return;
    const [text, wrong] = await Promise.all([detail.selection ? this.selectedText(tab.id) : "", detail.editable ? this.spelling.at(tab.id) : null]);
    const { items, actions } = this.items(tab, detail, text, wrong);
    const handle = await app.transients.open({
      component: "app_shell_menu", lane: "interactive",
      source: { appId: app.config.appId, windowInstanceId: new URLSearchParams(location.search).get("windowInstanceId"), coordinateSpace: "window" },
      anchor: { x: Math.max(0, Number(detail.x) || 0), y: app._getBaseHeight() + Math.max(0, Number(detail.y) || 0), width: 0, height: 0 },
      placement: "bottom-start",
      behavior: { keyboard: "navigation", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true },
      props: { type: "browser-page-menu", appId: app.config.appId, items }
    });
    const result = await handle.closed;
    if (result?.reason === "action") await actions.get(result.action)?.();
  }

  async selectedText(tabId) {
    const answer = await this.app.bus.request("evaluate_js", { tabId, script: SELECTED_TEXT }, 300).catch(() => null);
    return typeof answer?.result === "string" ? answer.result.replace(/\s+/gu, " ").trim() : "";
  }

  items(tab, { linkUri, imageUri, editable, selection }, text, wrong = null) {
    const { app } = this, { bus } = app, t = (key, vars) => app.t(key, vars);
    const actions = new Map(), items = [];
    const add = (label, action, options = {}) => {
      const id = `browser-page-menu-${actions.size + 1}`;
      actions.set(id, action);
      items.push({ id, action: id, label, ...options });
    };
    const separator = () => items.push({ type: "separator" });
    const edit = command => () => bus.editingCommand(tab.id, command);
    const copyText = value => () => navigator.clipboard?.writeText(value);
    const openWindow = extra => () => app.windowActions.pressed(() => app.windowActions.open({ url: linkUri, ...extra }));

    if (wrong) {
      for (const guess of wrong.guesses) add(guess, () => this.spelling.replace(tab.id, wrong.word, guess));
      if (!wrong.guesses.length) add(t("No suggestions"), () => {}, { disabled: true });
      // What is written in a private window leaves nothing behind.
      if (!app.isIncognito) add(t("Add “{word}” to the dictionary", { word: wrong.word }), () => this.spelling.learn(wrong.word));
      separator();
    }
    if (isAppLink(linkUri)) {
      add(t("Open Link"), () => openAppLink(app, { tabId: tab.id, url: linkUri }));
      add(t("Copy Link Address"), copyText(linkUri));
      separator();
    } else if (linkUri) {
      add(t("Open Link in New Tab"), () => app.newTab({ url: linkUri, active: false }));
      add(t("Open Link in New Window"), openWindow());
      add(t("Open Link in Incognito Window"), openWindow({ incognito: true }));
      add(t("Save Link As…"), () => app.saveAs.link(tab.id, linkUri));
      add(t("Copy Link Address"), copyText(linkUri));
      separator();
    }
    if (imageUri) {
      add(t("Open Image in New Tab"), () => app.newTab({ url: imageUri }));
      add(t("Save Image As…"), () => app.saveAs.link(tab.id, imageUri));
      add(t("Copy image"), () => this.copyImage(tab.id, imageUri));
      add(t("Copy Image Address"), copyText(imageUri));
      separator();
    }
    if (editable) {
      add(t("Undo"), edit("Undo"), { shortcut: "Ctrl+Z" });
      add(t("Redo"), edit("Redo"), { shortcut: "Ctrl+Shift+Z" });
      separator();
    }
    if (editable || selection) {
      if (editable) add(t("Cut"), edit("Cut"), { shortcut: "Ctrl+X" });
      add(t("Copy"), edit("Copy"), { shortcut: "Ctrl+C" });
      if (editable) add(t("Paste"), edit("Paste"), { shortcut: "Ctrl+V" });
      add(t("Select All"), edit("SelectAll"), { shortcut: "Ctrl+A" });
      if (text) {
        const engine = app.settingsStore.searchEngine(), shown = [...text];
        add(t("Search {engine} for “{text}”", { engine: engine.name, text: shown.length > SHOWN ? `${shown.slice(0, SHOWN).join("")}…` : text }),
          () => app.newTab({ url: engine.url + encodeURIComponent(text) }));
      }
      separator();
    }
    add(t("Back"), () => bus.goBack(tab.id), { disabled: !tab.canGoBack, shortcut: "Alt+Left" });
    add(t("Forward"), () => bus.goForward(tab.id), { disabled: !tab.canGoForward, shortcut: "Alt+Right" });
    add(t("Reload"), () => bus.reload(tab.id), { shortcut: "Ctrl+R" });
    separator();
    add(t("Save Page As…"), () => app.saveAs.page(tab));
    add(t("View Page Source"), () => app.viewPageSource(tab.id));
    add(t("Inspect"), () => bus.inspect(tab.id), { shortcut: "F12" });
    add(t("Print…"), () => bus.print(tab.id), { shortcut: "Ctrl+P" });
    separator();
    // Zoom and permissions belong to the page being viewed, not to the Browser as a whole: they are here
    // (or behind the lock icon), not in the main menu.
    add(`${t("Zoom In")} (${Math.round(app._zoomForTab(tab) * 100)}%)`, () => app.adjustPageZoom(0.1, tab.id), { shortcut: "Ctrl++" });
    add(t("Zoom Out"), () => app.adjustPageZoom(-0.1, tab.id), { shortcut: "Ctrl+-" });
    add(t("Reset Zoom"), () => app.setPageZoom(1.0, tab.id), { shortcut: "Ctrl+0" });
    separator();
    add(t("Site Settings…"), () => app._openSiteInfoPanel());
    return { items, actions };
  }

  /** The picture itself goes to the clipboard, fetched with the tab's own sign-in (browser_copy_image.rs). */
  async copyPicture(tabId, uri) {
    let source = uri;
    if (!uri.startsWith("data:image/")) {
      const picture = await this.app.bus.request("fetch_image", { tabId, uri }, 25_000);
      if (!picture?.ok) throw new Error(picture?.error?.message || "The picture did not arrive");
      source = `data:${picture.mimeType};base64,${picture.data}`;
    }
    const taken = await this.app.bus.request("copy_png", { data: await this.toPng(source) });
    if (!taken?.ok) throw new Error(taken?.error?.message || "The clipboard did not take it");
  }

  async copyImage(tabId, uri) {
    try {
      await this.copyPicture(tabId, uri);
    } catch (error) {
      this.app.log.warn("A picture was not copied", { message: error?.message });
      await appDialogs.alert("The picture could not be copied.", { title: "Browser" });
    }
  }
}
