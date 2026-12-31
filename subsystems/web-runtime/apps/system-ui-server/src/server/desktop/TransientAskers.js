// Whether the one who asked for a menu or a question is still there. A question without an asker is taken away and counts as
// "cancel" (DesktopWindowService). Two ways to tell: its window left the list of windows, or its page's connection ended and
// the page didn't come back (the page crashed, the app was stopped). Questions of the server itself have neither and stay.

/** How long a page may take to connect again. A live page needs a tenth of a second. */
export const BACK_WITHIN_MS = 3000;

export class TransientAskers {
  /** @param {{ sockets: () => Map | undefined, clients: () => Map | undefined, isHidden?: (id: string) => boolean, gone: (requestId: string) => void, backWithinMs?: number }} options
   *  `clients`: the pages by connection (UiControllerService); `isHidden`: a window kept warm, closed for the person only */
  constructor({ sockets, clients, isHidden = () => false, gone, backWithinMs = BACK_WITHIN_MS }) {
    Object.assign(this, { sockets, clients, isHidden, gone, backWithinMs });
    this.newest = new Set();
  }

  /** The newest list of windows. Returns whether the window of an entry is gone by it. */
  windows(list) {
    const before = this.newest;
    this.newest = new Set(list.map((window) => window.windowInstanceId).filter(Boolean));
    return (entry) => {
      const id = entry.source?.windowInstanceId;
      if (!id) return false;
      if (this.newest.has(id)) { entry.sourceSeen = true; return false; }
      // "singleton-<app>" is also what a page calls itself when its window has no id, so it counts only once it was in the list.
      return (!id.startsWith("singleton-") || entry.sourceSeen === true || before.has(id)) && !this.isHidden(id);
    };
  }

  /** The page behind a connection now, read before the question opens. */
  page(socketId) { return this.clients()?.get(socketId)?.controllerInstanceId || null; }

  /** Watch the connection that asked until its page is really gone. */
  watch(requestId, socketId, page) {
    if (!socketId || !page) return; // a program without a page, such as os-cfg, asks and leaves
    const ended = () => {
      const timer = setTimeout(() => {
        const back = [...(this.clients()?.values() || [])].find((client) => client.controllerInstanceId === page && client.socket?.id !== socketId);
        if (back) this.watch(requestId, back.socket?.id, page);
        else this.gone(requestId);
      }, this.backWithinMs);
      timer.unref?.();
    };
    const socket = this.sockets()?.get?.(socketId);
    if (socket) socket.on("disconnect", ended);
    else ended();
  }
}
