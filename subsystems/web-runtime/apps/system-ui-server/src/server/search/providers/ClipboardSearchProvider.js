import { OmniSearchProvider } from "../OmniSearchProvider.js";

// Launcher search: things copied before, from the clipboard history service (which never keeps
// a password manager's secrets). Typing "clipboard" lists the latest; other words match the
// copied text. Enter copies the entry again. The list is read once per few seconds, not per key.
const CACHE_MS = 3000;
const KEYWORD = /^(clip|clipb|clipbo|clipboa|clipboar|clipboard|copied|pasted?)\b/u;

/** Matching history items: the latest few for "clipboard", text matches otherwise. */
export function clipboardMatches(items, query, { limit = 5 } = {}) {
  const q = String(query || "").trim().toLowerCase();
  if (q.length < 3) return [];
  const list = Array.isArray(items) ? items : [];
  if (KEYWORD.test(q)) {
    const rest = q.replace(KEYWORD, "").trim();
    return list.filter((i) => !rest || String(i.preview || "").toLowerCase().includes(rest)).slice(0, limit);
  }
  return list.filter((i) => i.kind === "text" && String(i.preview || "").toLowerCase().includes(q)).slice(0, limit);
}

export class ClipboardSearchProvider extends OmniSearchProvider {
  static id = "clipboard";
  static holds = ["clipboard"];
  static label = "Clipboard History";
  static icon = "bi bi-clipboard";
  static priority = 60;
  static defaultEnabled = true;

  async history() {
    if (this._cache && Date.now() - this._cache.at < CACHE_MS) return this._cache.items;
    const service = await this.appServer.getService("ClipboardService").catch(() => null);
    const read = service ? await service.history({ limit: 100 }) : { ok: true, items: [] };
    if (!read?.ok) throw new Error(read?.error || "The clipboard history can't be read");
    const items = read.items;
    this._cache = { at: Date.now(), items };
    return items;
  }

  async search(query) {
    if (String(query || "").trim().length < 3) return [];
    const matches = clipboardMatches(await this.history(), query);
    return matches.map((item, n) => this.createResult({
      id: `clip:${item.id}`,
      title: item.kind === "image" ? "Copied picture" : String(item.preview || "").replace(/\s+/gu, " ").trim().slice(0, 120),
      subtitle: "Clipboard history · Enter copies it again",
      icon: item.kind === "image" ? "bi bi-image" : "bi bi-clipboard",
      category: "Clipboard History",
      badge: "COPY",
      score: 420 - n,
      actions: [{ id: "default", label: "Copy", icon: "bi bi-clipboard-check" }],
      payload: { clipId: item.id },
    }));
  }

  async execute(item) {
    const service = await this.appServer.getService("ClipboardService");
    const id = item?.payload?.clipId;
    if (!id) throw new Error("No clipboard entry to copy.");
    const result = await service.restore({ id });
    if (!result?.ok) throw Object.assign(new Error(result?.error || "Could not copy that entry."), { code: result?.code || "CLIPBOARD_WRITE_FAILED" });
    return result;
  }
}
