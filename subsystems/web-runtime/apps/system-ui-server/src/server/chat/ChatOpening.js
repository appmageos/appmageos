import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { WAITS_TO_OPEN } from "../../client/components/OsWaitingToOpen.js";
import { OpensByItself } from "../database/opensByItself.js";

const SERVICE = "UnifiedChatService", WHATSAPP = "WhatsAppBridgeManager";
const openings = new WeakMap(); // one for each session
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * Chat whose data can't be opened yet (docs/usage.md U3). Its service is then not there at all, so nothing that needs
 * it starts either: above all WhatsApp, whose messages would arrive while there is nowhere to keep them. This starts
 * the service again until it is there, and then WhatsApp, whose own start was refused with it.
 */
export class ChatOpening extends BaseClass {
  /** @param {object} appServer the session's own, or an application's view of it */
  static of(appServer) {
    const session = appServer?.io ?? appServer ?? ChatOpening;
    if (!openings.has(session)) openings.set(session, new ChatOpening(appServer));
    return openings.get(session);
  }

  // Longer than ServiceRegistry refuses a service that failed (10 s): each time is a real try.
  constructor(appServer, { againMs = 11_000, copyAgainMs = 5 * 60_000 } = {}) {
    super(appServer);
    /** The error that says why Chat is not open (code WAITS_TO_OPEN); null when it is, or failed for another reason. */
    this.waits = null;
    Object.assign(this, { againMs, copyAgainMs, tried: 0, running: false });
  }

  /** Before each try to open the data. A copy that did not come out whole is a whole copy each time, whoever asks. */
  begin() {
    if (this.waits?.details?.reason === "COPY_NOT_WHOLE" && Date.now() - this.tried < this.copyAgainMs * 0.9) throw this.waits;
    this.tried = Date.now();
  }

  /** The service did not start because of this error. */
  failed(error) {
    this.waits = error?.code === WAITS_TO_OPEN ? error : null;
    if (!this.waits || this.running) return;
    this.running = true;
    let first = true;
    const again = async () => {
      if (first) { first = false; throw error; }
      try { await this.appServer.getService(SERVICE); } catch (failure) {
        if (failure?.code === "SERVICE_CLOSED") opening.stop();
        throw this.waits || failure;
      }
    };
    const opening = new OpensByItself({ log: this.log, againMs: this.againMs, copyAgainMs: this.copyAgainMs });
    // Outside the failed start: called from within it, asking for the service again reads as a circle.
    const outside = (run) => { const context = this.appServer.getContextManager?.(); return context?.run ? context.run({ boot: true, serviceLoadChain: [] }, run) : run(); };
    outside(() => opening.start(again, () => this._opened())).catch((failure) => this.log.error("Chat is not opened again by itself", { error: failure?.message }));
  }

  succeeded() { this.waits = null; }

  async _opened() {
    this.running = false;
    this.appServer.io?.emit?.("chat-conversations-refresh", {});
    for (let i = 0; i < 5; i++) {
      try { await this.appServer.getService(WHATSAPP); return; } catch (error) {
        if (error?.code === "SERVICE_CLOSED") return;
        this.log.warn("WhatsApp did not start after Chat was opened", { error: error?.message });
      }
      await pause(this.againMs);
    }
  }
}
