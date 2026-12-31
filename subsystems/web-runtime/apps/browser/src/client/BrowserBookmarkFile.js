import { appDialogs } from "@appmage/app-sdk/component";

/** The bookmark file every browser reads and writes (the "Netscape" HTML format). */
const ENTRY = /<(\/?dl|h3|a|\/h3)\b((?:"[^"]*"|'[^']*'|[^'">])*)>([^<]*)/giu;
const LONGEST = 2048;
/** As many as sync takes (AccountSyncRpc.reconcile). */
export const MOST_BOOKMARKS = 5000;
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

const decode = text => text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/giu, (whole, decimal, hex, name) => {
  if (name) return NAMED[name.toLowerCase()] ?? whole;
  const code = decimal ? Number(decimal) : parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
});
const encode = text => String(text ?? "").replace(/[&<>"]/gu, sign => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[sign]};`);
const attribute = (attributes, name) => {
  const found = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "iu").exec(attributes);
  return found ? decode(found[1] ?? found[2] ?? found[3]) : null;
};
const clean = text => decode(text).replace(/\s+/gu, " ").trim();

/** `{ title, url, folder }` of every web page in the file; `other` counts entries that are none (scripts, feeds). */
export function readBookmarkFile(text) {
  const folders = [], bookmarks = [];
  let opening = null, other = 0;
  for (const [, tag, attributes, inside] of String(text).matchAll(ENTRY)) {
    const kind = tag.toLowerCase();
    // The bookmarks bar itself is no folder: its entries stand on ours, too.
    if (kind === "h3") opening = attribute(attributes, "PERSONAL_TOOLBAR_FOLDER")?.toLowerCase() === "true" ? "" : clean(inside);
    else if (kind === "dl") { folders.push(opening ?? ""); opening = null; }
    else if (kind === "/dl") folders.pop();
    else if (kind === "a") {
      const url = attribute(attributes, "HREF")?.trim() || "";
      if (!/^https?:\/\/[^/]/iu.test(url) || url.length > LONGEST) { other++; continue; }
      bookmarks.push({ title: clean(inside).slice(0, 300) || url, url, folder: folders.filter(Boolean).join(" / ").slice(0, 200) });
    }
  }
  return { bookmarks, other };
}

export function writeBookmarkFile(bookmarks, title = "") {
  const folders = Map.groupBy(bookmarks.filter(bookmark => /^https?:/iu.test(bookmark.url || "")), bookmark => bookmark.folder || "");
  const lines = (list, indent) => (list || []).map(({ url, title }) => `${indent}<DT><A HREF="${encode(url)}">${encode(title || url)}</A>`);
  return ["<!DOCTYPE NETSCAPE-Bookmark-file-1>", '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">', `<TITLE>${encode(title)}</TITLE>`, `<H1>${encode(title)}</H1>`, "<DL><p>",
    ...[...folders].filter(([name]) => name).flatMap(([name, list]) => [`    <DT><H3>${encode(name)}</H3>`, "    <DL><p>", ...lines(list, "        "), "    </DL><p>"]),
    ...lines(folders.get(""), "    "), "</DL><p>", ""].join("\n");
}

const BOOKMARKS = "appmage.browser.bookmarks";
const ROOM = "appmage.browser.roomCheck";
/** Characters that stay free in the storage all profiles share, for the tabs of open windows. */
const ROOM_FOR_TABS = 512 * 1024;
const LARGEST_FILE = 20 * 1024 * 1024;
const REFUSED = {
  FILE_TOO_LARGE: "Nothing was imported: the file is larger than 20 MB.",
  TOO_MANY: "Nothing was imported: the file has {count} new bookmarks, and there is room for {room}. The Browser keeps up to {most}.",
  NO_ROOM: "Nothing was imported: these bookmarks need more space than the Browser has. Remove some bookmarks or import a smaller file."
};
const refused = (code, vars = {}) => Object.assign(new Error(REFUSED[code].replace(/\{(\w+)\}/gu, (_, name) => vars[name] ?? MOST_BOOKMARKS)), { code, vars });

/** Import and Export in the Bookmark Manager (B-MARK). */
export class BrowserBookmarkFile {
  constructor(app) { this.app = app; }

  /** Whether this profile's storage can hold these bookmarks and still has room for saved tabs. Changes nothing. */
  fits(bookmarks) {
    const { profileStorage: storage } = this.app, prior = storage.getItem(BOOKMARKS);
    try {
      storage.setItem(BOOKMARKS, JSON.stringify(bookmarks));
      storage.setItem(ROOM, "0".repeat(ROOM_FOR_TABS));
      return true;
    } catch { return false; } finally {
      storage.removeItem(ROOM);
      if (prior === null) storage.removeItem(BOOKMARKS); else storage.setItem(BOOKMARKS, prior);
    }
  }

  /** Adds all that is not there yet, or nothing, and answers the numbers. */
  async importFrom(filePath) {
    const { app } = this;
    if (app.isIncognito) throw new Error("A private window keeps no bookmarks: import in a normal window");
    const { size } = await app.rpc("FileManagerRpc.getFileMetadata", { filePath });
    if (!(size <= LARGEST_FILE)) throw refused("FILE_TOO_LARGE");
    const { content } = await app.rpc("FileManagerRpc.readFile", { filePath });
    const { bookmarks, other } = readBookmarkFile(content);
    if (!bookmarks.length) throw new Error("No bookmarks in this file");
    const known = new Set(app.bookmarks.map(bookmark => bookmark.url));
    const added = bookmarks.filter(({ url }) => !known.has(url) && known.add(url));
    const room = Math.max(0, MOST_BOOKMARKS - app.bookmarks.length);
    if (added.length > room) throw refused("TOO_MANY", { count: added.length, room });
    if (added.length) {
      const all = [...app.bookmarks, ...added.map(bookmark => ({ id: `bm_${crypto.randomUUID()}`, icon: "globe", favicon: null, ...bookmark }))];
      if (!this.fits(all)) throw refused("NO_ROOM");
      app.bookmarks.splice(0, app.bookmarks.length, ...all);
      app._bookmarksChanged();
    }
    return { added: added.length, known: bookmarks.length - added.length, other };
  }

  async exportTo(filePath) {
    const { bookmarks } = this.app;
    await this.app.rpc("FileManagerRpc.writeFile", { filePath, content: writeBookmarkFile(bookmarks, this.app.t("Bookmarks")) });
    return { count: bookmarks.length };
  }

  async askImport() {
    const { app } = this;
    const handle = await app.transients.open(app.saveAs.dialog({ mode: "open-file", path: await app.defaultPickerFolder(), title: app.t("Import bookmarks"),
      filterGroups: [{ label: app.t("Bookmark files"), patterns: ["*.html", "*.htm"] }], allowAllFiles: false }));
    const result = await handle.closed;
    if (result?.action !== "confirm" || !result.payload?.path) return;
    let text, vars;
    try {
      vars = await this.importFrom(result.payload.path);
      text = "New bookmarks: {added}. Already there: {known}. Not web pages: {other}.";
    } catch (error) {
      app.log.warn("Bookmarks were not imported", { message: error?.message });
      vars = error?.vars;
      text = REFUSED[error?.code] || "No bookmarks were imported. Choose the HTML file that the other browser made with Export bookmarks.";
    }
    await appDialogs.alert(text, { title: "Import bookmarks", vars: { ...vars, most: MOST_BOOKMARKS } });
  }

  async askExport() {
    const { app } = this;
    try {
      const path = await app.saveAs.choose("bookmarks.html", { title: app.t("Export bookmarks"), defaultExtension: ".html", allowAllFiles: false, filterGroups: [{ label: app.t("Bookmark files"), patterns: ["*.html", "*.htm"] }] });
      if (!path) return;
      const { count } = await this.exportTo(path);
      await appDialogs.alert("Bookmarks saved: {count}.", { title: "Export bookmarks", vars: { count } });
    } catch (error) {
      app.log.warn("Bookmarks were not exported", { message: error?.message });
      await appDialogs.alert("The bookmarks could not be saved. Choose another folder and try again.", { title: "Export bookmarks" });
    }
  }
}
