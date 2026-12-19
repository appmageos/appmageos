import { contractError } from "../../core/ApplicationContract.js";

const INPUT_MAX = 1024;
const CONTROL = /[\u0000-\u001f\u007f]/u;

// Shared bounded owned-session access used by Terminal and embedded editor drawers.
// No event listeners, renderer construction or new agent execution registry.
export class TerminalSessionAccess {
  constructor({ panel, isLive }) { this.panel = panel; this.isLive = isLive || (() => true); }
  live() {
    if (!this.isLive()) throw contractError("STALE_TARGET", "The Terminal panel changed or was closed");
    if (!this.panel.getSafeState().ready) throw contractError("TARGET_NOT_READY", "Terminal is still starting");
    return this.panel;
  }

  session(sessionId) {
    const found = this.live().getSafeState().sessions.find(item => item.id === sessionId);
    if (!found) throw contractError("TARGET_NOT_FOUND", `No terminal tab with id ${sessionId}`);
    return found;
  }

  async sendInput({ sessionId, text, enter = false, confirm }) {
    const panel = this.live();
    if (confirm !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "This runs text in a shell as the user: pass confirm:true after the user approves");
    const target = sessionId ?? panel.getSafeState().activeSessionId;
    if (target == null) throw contractError("TARGET_NOT_FOUND", "There is no terminal tab");
    this.session(String(target));
    if (typeof text !== "string" || text.length > INPUT_MAX || CONTROL.test(text) || (!text.length && !enter)) throw contractError("INVALID_COMMAND_INPUT", `text must be printable, at most ${INPUT_MAX} characters; control characters are not accepted`);
    const result = await panel.sendInput(String(target), enter ? `${text}\n` : text);
    // the write is done by now: a target that changed during it is reported as stale, and says that the bytes WERE admitted
    if (!this.isLive() || !panel.getSafeState().sessions.some(item => item.id === String(target))) {
      throw Object.assign(contractError("STALE_TARGET", "The terminal tab changed or closed while the input was sent; the shell may have received it"), { admitted: result?.accepted === true });
    }
    if (result?.accepted !== true) throw contractError("INPUT_NOT_ACCEPTED", "The shell did not accept the input");
    return { sessionId: String(target), characters: text.length, entered: enter === true, accepted: true };
  }

  async readOutput({ sessionId, maxBytes = 2048 }) {
    const panel = this.live();
    const target = String(sessionId ?? "");
    this.session(target);
    if (!Number.isInteger(maxBytes) || maxBytes < 256 || maxBytes > 8192) throw contractError("INVALID_COMMAND_INPUT", "maxBytes must be an integer from 256 to 8192");
    const snapshot = await panel.rpc("TerminalRpc.readOutputSnapshot", { sessionId: target, maxBytes });
    if (!this.isLive() || !panel.getSafeState().sessions.some(item => item.id === target)) throw contractError("STALE_TARGET", "The terminal tab changed or closed while its output was read");
    // a malformed or over-bound backend answer is refused, never coerced into a plausible one
    const invalid = reason => contractError("BACKEND_RESPONSE_INVALID", `The shell output response was refused: ${reason}`);
    if (!snapshot || typeof snapshot !== "object" || snapshot.sessionId !== target) throw invalid("wrong session");
    if (typeof snapshot.output !== "string") throw invalid("output is not text");
    const returnedBytes = new TextEncoder().encode(snapshot.output).length;
    if (returnedBytes > maxBytes) throw invalid("more bytes than requested");
    if (!Number.isInteger(snapshot.outputBytes) || snapshot.outputBytes !== returnedBytes) throw invalid("byte count does not match the text");
    if (typeof snapshot.truncated !== "boolean" || typeof snapshot.exited !== "boolean") throw invalid("state flags are missing");
    if (snapshot.exitCode !== null && snapshot.exitCode !== undefined && !Number.isInteger(snapshot.exitCode)) throw invalid("exit code is not an integer");
    if (!Number.isInteger(snapshot.outputRevision) || snapshot.outputRevision < 0) throw invalid("revision is not a count");
    return {
      sessionId: target, output: snapshot.output, outputBytes: returnedBytes, truncated: snapshot.truncated,
      exited: snapshot.exited, exitCode: Number.isInteger(snapshot.exitCode) ? snapshot.exitCode : null,
      outputRevision: snapshot.outputRevision
    };
  }
}
