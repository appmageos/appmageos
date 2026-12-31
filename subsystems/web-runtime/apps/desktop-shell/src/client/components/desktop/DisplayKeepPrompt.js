import { chosen } from "./SessionEndPrompt.js";

/**
 * "Keep these display settings?" for a change the Assistant made (system-ui-server desktop/DisplayTrial.js): the same
 * question and countdown as in Settings. The server counts too, so a question that nobody can see changes nothing.
 */
export class DisplayKeepPrompt {
  /** @param {{ rpc: Function, t: Function, showDialog: Function, log?: object }} host */
  constructor(host) {
    this.host = host;
    this.newest = null;
    this.asking = false;
  }

  attach(socket) {
    if (!socket?.on || this.socket) return;
    this.socket = socket;
    socket.on("display-trial:ask", ({ requestId } = {}) => {
      this.newest = requestId;
      this.show().catch((error) => this.host.log?.warn("The question about the displays failed", { error: error?.message }));
    });
  }

  /** One question at a time. After a change that came while it was open, it is asked anew: the answer was for another picture. */
  async show() {
    if (this.asking) return;
    this.asking = true;
    try {
      while (this.newest) {
        const asked = this.newest;
        const keep = await this.ask(asked);
        if (asked !== this.newest) continue;
        this.newest = null;
        if (keep !== null) await this.host.rpc("OSConfigurationRpc.answerDisplayQuestion", { requestId: asked, keep });
      }
    } finally { this.asking = false; }
  }

  /** true, false, or null when another surface asks or it is over. */
  async ask(requestId) {
    const { rpc, t, showDialog } = this.host;
    const claim = await rpc("OSConfigurationRpc.claimDisplayQuestion", { requestId });
    if (!claim?.claimed) return null;
    const answer = await showDialog("choice", t("The Assistant changed the displays. Without an answer, everything goes back."), {
      title: t("Keep these display settings?"),
      humanOnly: true, // only the person sees whether the picture is usable
      focusCancel: true, // an Enter meant for the window below keeps nothing
      countdown: { seconds: claim.seconds, text: t("Reverting in {seconds} seconds...") },
      actions: [
        { id: "cancel", value: "revert", label: t("Revert") },
        { id: "keep", value: "keep", label: t("Keep"), primary: true },
      ],
    });
    return chosen(answer) === "keep";
  }
}
