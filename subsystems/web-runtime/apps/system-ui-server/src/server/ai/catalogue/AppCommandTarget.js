// The live target an app command runs on. `do app:<appId>:<command>` needs the app's
// window to be open with its controller ready; a person would open the app first, so this does
// too: it finds a ready surface declaring the command, else launches the app and waits for one.
// The command itself then runs through os_semantic_ui (approval, verification) unchanged.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class AppCommandTarget {
  /** @param {{ getService(name: string): Promise<object> }} appServer */
  constructor(appServer, { timeoutMs = 12_000, pollMs = 250, shownWaitMs = 4_000 } = {}) {
    this.appServer = appServer;
    this.timeoutMs = timeoutMs;
    this.pollMs = pollMs;
    this.shownWaitMs = shownWaitMs;
  }

  _find(controller, appId, commandId, stateId = null) {
    const declaring = controller.allTargets().filter((t) => t.readinessPhase === "ready"
      && (t.commands || []).some((c) => c.id === commandId && (!stateId || c.stateIds?.includes(stateId))));
    // An app's part hosted on a shell surface (Quick Look in the system overlay) registers its
    // commands there, under the shell's own id: the command id is the app's, so it is the same command.
    const own = declaring.filter((t) => t.appId === appId);
    const ready = own.length ? own : declaring.filter((t) => String(t.surface || "").startsWith("shell:"));
    ready.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return ready[0] || null;
  }

  /**
   * 2026-12-10 default b2: "write a summary as a Word document and open it" made the document in an
   * Office window that was open but not on screen, and the reply said "opened it in Office". A
   * command the person sees (not background) runs where they can see it, as a person would bring
   * the app up first: a window not on screen, or behind another, is brought up (an ordinary launch
   * of an open app raises it). Returns true once it is on screen and in front, false when it is not
   * after a few seconds, null when the window list cannot be read.
   */
  async _show(appId, target, launched) {
    const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
    if (typeof windows?.listCompositorWindows !== "function") return null;
    const mine = (w) => (w.windowInstanceId ? w.windowInstanceId === target.windowInstanceId : (w.appId === appId || w.nativeAppId === appId));
    const look = async () => {
      const list = await windows.listCompositorWindows().catch(() => null);
      if (!Array.isArray(list) || !list.length) return null;
      const own = list.filter(mine);
      return own.some((w) => !w.minimized && w.active) ? "front" : own.some((w) => !w.minimized) ? "behind" : "absent";
    };
    let seen = await look();
    if (seen === "front") return true;
    if (!launched || seen === "behind") {
      const registry = await this.appServer.getService("DesktopAppRegistryService");
      await registry.launchApp(appId, target.windowInstanceId ? { windowInstanceId: target.windowInstanceId } : {});
    }
    for (let waited = 0; waited < this.shownWaitMs; waited += this.pollMs) {
      await sleep(this.pollMs);
      seen = await look();
      if (seen === "front") return true;
    }
    return seen === null ? null : false;
  }

  /**
   * { surface, appId, windowInstanceId, controllerInstanceId, generation }, launching the app if needed.
   * `background`: the command needs no window on screen (catalogue entry background: true), so a
   * launch creates the window hidden; it is not opened or raised for the person.
   * `state`: the state to read. Only an open app has one; looking at it opens and raises nothing.
   */
  async resolve(appId, commandId, { surface = null, background = false, state = null } = {}) {
    const controller = await this.appServer.getService("UiControllerService");
    let target = this._find(controller, appId, commandId, state);
    if (state && !target) throw Object.assign(new Error(`${appId} isn't open, so there is nothing to read in it. Open it first if the person wants to see it.`), { code: "APP_NOT_OPEN" });
    let launched = false;
    // A command hosted on a shell surface is not in the app's window: opening the app does not
    // reach it (2026-12-06: Files opened, then "did not become ready for files.quicklook.go").
    if (!target && String(surface || "").startsWith("shell:")) {
      throw Object.assign(new Error(`${commandId} runs on the desktop (${surface}), where it is not loaded now; nothing was done. Tell the user it is not available right now.`), { code: "SURFACE_NOT_READY" });
    }
    if (!target) {
      const registry = await this.appServer.getService("DesktopAppRegistryService");
      await registry.launchApp(appId, background ? { background: true } : {});
      launched = true;
      for (let waited = 0; !target && waited < this.timeoutMs; waited += this.pollMs) {
        await sleep(this.pollMs);
        target = this._find(controller, appId, commandId);
      }
    }
    if (!target) {
      throw Object.assign(new Error(`${appId} did not become ready for ${commandId}${launched ? " after opening it" : ""}.`), { code: "APP_NOT_READY" });
    }
    const shown = background || state ? null : await this._show(appId, target, launched);
    return {
      launched,
      ...(launched && background ? { background: true } : {}),
      ...(shown === null ? {} : { shown }),
      target: { surface: target.surface, appId: target.appId, windowInstanceId: target.windowInstanceId,
        controllerInstanceId: target.controllerInstanceId, generation: target.generation },
    };
  }
}
