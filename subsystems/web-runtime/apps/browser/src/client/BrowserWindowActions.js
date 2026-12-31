import { contractError } from "@appmage/app-sdk";

/** Windows, closed tabs and profiles: one path for the menu, the keys and the commands. */
export class BrowserWindowActions {
  constructor(app) { this.app = app; }

  /** Another window of this app. `url` is an address or empty for the homepage. */
  async open({ incognito = false, profileId = this.app.profileId, url = "" } = {}) {
    const answer = await this.app.rpc("DesktopAppRegistryRpc.launchApp", {
      id: "org.appmage.Browser", browserProfileId: profileId, startupIntent: "new", ...(incognito ? { incognito: true } : {}), ...(url ? { url } : {})
    });
    if (answer?.success === false) throw contractError("NOT_OPENED", "The window did not open.");
    return { opened: true, incognito, profileId };
  }

  get #closed() { return this.app.isIncognito ? [] : this.app._recentlyClosed(); }

  /** Whether there is a closed "tab" or "window" to bring back. */
  canReopen(kind) { return this.#closed.some(record => record.kind === kind); }

  reopenTab() {
    const last = this.#take("tab").tab;
    return this.app.newTab({ url: last.url, title: last.title, favicon: last.favicon, icon: last.icon, pinned: last.pinned, isMuted: last.isMuted });
  }

  async reopenWindow() {
    const { app } = this, record = this.#take("window");
    let name;
    try {
      // Full storage: taking it off the list made the room that putting it back needs.
      name = app.sessions.put(record);
      const answer = await app._openSavedWindow(name);
      if (answer?.success === false) throw new Error(answer.error || "refused");
      return { tabs: record.tabs.length };
    } catch (error) {
      app.log.warn("The closed window did not open", { message: error?.message });
      if (name) app.sessions.forget({ name });
      app._recordRecentlyClosed(record, record.closedAt);
      throw contractError("NOT_OPENED", "The window did not open. It stays in the list of closed windows.");
    }
  }

  #take(kind) {
    if (this.app.isIncognito) throw contractError("PRIVATE_WINDOW", "A private window remembers no closed tabs or windows.");
    const record = this.app._takeRecentlyClosed(kind);
    if (!(kind === "window" ? record?.tabs?.length : record?.tab)) throw contractError("NOTHING_CLOSED", `There is no closed ${kind} to reopen.`);
    return record;
  }

  async createProfile(name) {
    const { app } = this;
    if (app.isIncognito) throw contractError("PRIVATE_WINDOW", "A profile is made from a normal window.");
    let id;
    try { id = app.profiles.create(name); } catch (error) {
      throw contractError("INVALID_COMMAND_INPUT", error?.name === "Error" ? error.message : "Could not save the profile. Check available storage.");
    }
    await this.open({ profileId: id });
    return { id, name: app.profiles.name(id) };
  }

  /** From a menu or a key: a window that did not open is said; nothing to reopen is no fault. */
  async pressed(action) {
    try { return await action(); } catch (error) {
      if (["NOTHING_CLOSED", "PRIVATE_WINDOW"].includes(error?.code)) return null;
      this.app.log.warn("A Browser window did not open", { message: error?.message });
      await this.app.alertDialog("The window could not be opened. Try again.").catch(() => {});
      return null;
    }
  }
}
