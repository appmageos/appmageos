// The picture of a trial that runs in a container (specs/cloud-try-compute-pool.md §9.7).
//
// Incus gives a virtual machine a screen that this host can stream. A container has none: it streams a private desktop
// of its own, which root in the guest opens (appmage-trial-desktop, appmage_dbus_server/trial_desktop.py). This asks for
// it through Incus and nothing else.
//
// The guest is a stranger: it can only answer with one of the words below. What else it says goes nowhere. It gets what
// belongs to this one session (its token, the relay's short-lived data) and nothing of this host's own.
import { execFile } from "node:child_process";
import { BaseClass, childEnvironment, childInput } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { isRecordedImage } from "./own-images.js";

const PROGRAM = "/usr/lib/appmage/appmage-trial-desktop";
const STATES = new Set(["starting", "media-restarting", "resized", "closed"]);
/** What the guest may say went wrong -> what the portal and the log are told. */
const REFUSALS = Object.freeze({
  NOT_A_TRIAL: "The guest doesn't take itself for a trial.",
  SESSION_TAKEN: "This guest already had its session.",
  NOT_FOUND: "This session is not open in the guest.",
  STREAM_NOT_ENDED: "The stream before this one could not be ended.",
  DESKTOP_ENDED: "The desktop in the guest has ended.",
  NOT_STARTED: "The desktop in the guest could not be started.",
  BAD_REQUEST: "The guest could not read what it was asked.",
  FAILED: "The guest could not do what it was asked.",
});
const fault = (code, message) => Object.assign(new Error(message), { code });

/** Runs the program in the guest: no terminal, a fixed environment, a deadline, a short answer. */
function execInGuest(name, action, input, { deadlineMs, maxAnswer }) {
  const args = ["exec", name, "--force-noninteractive", "--user", "0", "--cwd", "/", "--env", "PATH=/usr/bin:/usr/sbin", "--env", "HOME=/root", "--env", "LANG=C.UTF-8", "--", PROGRAM, action];
  return new Promise((resolve, reject) => {
    const child = execFile("incus", args, { timeout: deadlineMs, killSignal: "SIGKILL", maxBuffer: maxAnswer, encoding: "utf8", env: childEnvironment() },
      // A refusal ends with status 1 and an answer; the text of an error could hold the guest's.
      (error, stdout) => (error && (error.killed || typeof error.code !== "number") ? reject(fault("GUEST_NO_ANSWER", "The guest gave no usable answer.")) : resolve(stdout)));
    childInput(child).end(input);
  });
}

export class ContainerDesktops extends BaseClass {
  /**
   * @param {object} options
   * @param {object} options.incus  IncusProvider
   * @param {object} options.trialGuests  TrialGuests
   * @param {() => object} [options.ownImages]  where root's record of our images is (tests)
   * @param {Function} [options.exec]  (name, action, input, limits) => what the guest answered
   */
  constructor({ incus, trialGuests, ownImages = () => undefined, exec = execInGuest, deadlineMs = 20_000 }) {
    super();
    Object.assign(this, { incus, trialGuests, ownImages, exec, deadlineMs });
  }

  /** Whether NAME is a container. A virtual machine keeps its own way. */
  async isContainer(name) {
    // Only a host for trials has containers with a desktop; anywhere else Incus isn't even asked.
    if (!(await this.trialGuests.trialUser())) return false;
    return (await this.incus.getInstance(name))?.type === "container";
  }

  open(name, { sessionId, agentManagerUrl, signalingToken, turnServer, displayTarget, policy }) {
    return this._checked(name, "open", { sessionId, agentManagerUrl, signalingToken, turnServer, displayTarget, policy });
  }

  reconnect(name, { sessionId, signalingToken, turnServer }) {
    return this._checked(name, "reconnect", { sessionId, signalingToken, turnServer });
  }

  resize(name, { sessionId, displayTarget }) { return this._checked(name, "resize", { sessionId, displayTarget }); }

  /**
   * Always possible, also when the mark or the image was taken back; only never in a guest that this host didn't make.
   * A guest that is gone or stopped has no desktop to close.
   */
  async close(name, { sessionId }) {
    let guest;
    try { guest = await this.trialGuests.recorded(name); } catch (error) {
      if (error?.notFound || error?.statusCode === 404) return "closed";
      throw error;
    }
    if (!guest) throw fault("NOT_A_TRIAL_GUEST", "This is not a guest of a trial on this computer.");
    if (String(guest.status).toLowerCase() !== "running") return "closed";
    try { return await this._ask(name, "close", { sessionId }); } catch (error) {
      if (error.code === "NOT_FOUND") return "closed";
      throw error;
    }
  }

  /** Asked each time: the host's mark, the agent's record of the guest by its Incus id, and root's record of its image. */
  async _checked(name, action, asked) {
    if (!(await this.trialGuests.admits({ name, step: "show" }))) throw fault("NOT_A_TRIAL_GUEST", "This is not a guest of a trial on this computer.");
    if (!(await this.trialGuests.allowsContainers())) throw fault("CONTAINERS_NOT_ALLOWED", "This host runs trials only in virtual machines.");
    const { type, config = {} } = await this.incus.getInstance(name);
    if (type !== "container") throw fault("NOT_A_TRIAL_GUEST", "This is not a container.");
    if (!(await isRecordedImage(config["volatile.base_image"], this.ownImages()))) throw fault("IMAGE_REFUSED", "The image of this container is no longer accepted on this computer.");
    return this._ask(name, action, asked);
  }

  async _ask(name, action, asked) {
    const started = Date.now();
    let answer;
    try {
      answer = JSON.parse(await this.exec(name, action, JSON.stringify(asked), { deadlineMs: this.deadlineMs, maxAnswer: 4096 }));
    } catch { answer = null; }
    const state = answer?.ok === true && STATES.has(answer.state) ? answer.state : null;
    if (state) {
      this.log.info("The desktop of a container trial", { name, action, state, ms: Date.now() - started });
      return state;
    }
    const code = answer?.ok === false && Object.hasOwn(REFUSALS, answer.code) ? answer.code : "GUEST_NO_ANSWER";
    this.log.warn("The desktop of a container trial was refused", { name, action, code, ms: Date.now() - started });
    throw fault(code, REFUSALS[code] || "The guest gave no usable answer.");
  }
}
