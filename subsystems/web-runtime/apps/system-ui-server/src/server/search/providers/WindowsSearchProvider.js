import { OmniSearchProvider } from "../OmniSearchProvider.js";

// Launcher search: the windows open now, by title or app ("mail", "invoice.pdf"). Enter brings
// the window forward, out of minimized if it was. The Assistant's own window is left out.
const HIDDEN_APPS = new Set(["org.appmage.Agent"]);
const words = (text) => String(text || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** How well a window fits the query: 0 when it doesn't. */
export function windowScore(win, query) {
  const q = String(query || "").trim().toLowerCase();
  if (q.length < 2) return 0;
  const title = String(win?.title || "").toLowerCase();
  const app = String(win?.appId || "").toLowerCase();
  const appName = app.split(".").pop();
  if (title === q || appName === q) return 640;
  if (title.startsWith(q) || appName.startsWith(q)) return 600;
  if (words(title).some((w) => w.startsWith(q)) || title.includes(q)) return 560;
  const parts = words(q);
  if (parts.length > 1 && parts.every((p) => title.includes(p) || appName.includes(p))) return 520;
  return 0;
}

export class WindowsSearchProvider extends OmniSearchProvider {
  static id = "windows";
  static holds = { none: "titles of open windows, as DesktopWindowRpc lists them" };
  static label = "Open Windows";
  static icon = "bi bi-window-stack";
  static priority = 32;
  static opensOnly = true;
  static defaultEnabled = true;

  async search(query) {
    if (String(query || "").trim().length < 2) return [];
    const service = await this.appServer.getService("DesktopWindowService").catch(() => null);
    const windows = service ? await service.listWindows() : [];
    const results = [];
    for (const win of Array.isArray(windows) ? windows : []) {
      if (!win?.id || HIDDEN_APPS.has(win.appId) || win.running === false) continue;
      const score = windowScore(win, query);
      if (!score) continue;
      const appName = String(win.appId || "").split(".").pop() || "";
      results.push(this.createResult({
        id: `window:${win.id}`,
        title: win.title || appName,
        subtitle: win.minimized ? `${appName} · minimized` : appName,
        category: "Open Windows",
        badge: "WINDOW",
        score,
        actions: [{ id: "default", label: "Switch to", icon: "bi bi-box-arrow-in-up-right" }],
        payload: { windowId: win.id, minimized: Boolean(win.minimized) },
      }));
    }
    return results;
  }

  async execute(item) {
    const service = await this.appServer.getService("DesktopWindowService");
    const id = item?.payload?.windowId;
    if (!id) throw new Error("No window to switch to.");
    if (item.payload.minimized) await service.performWindowAction({ id, action: "unminimize" });
    await service.performWindowAction({ id, action: "activate" });
    return { ok: true, windowId: id };
  }
}
