// The question before a program or a website gets this computer's screen.
//
// The screen-share portal (appmage-streamd --capture-portal, src/capture_portal.rs) asks here over a user-only socket
// ($XDG_RUNTIME_DIR/appmage-screen-share/question.sock, directory 0700, socket 0600):
//
//   portal -> {"t":"screen-request","what":"share"|"picture"|"pick","app":...,"program":...}\n
//   here   -> {"t":"allow","monitor":...}\n | {"t":"deny","code":...}\n
//   portal -> done\n   (only after "pick": the person has chosen)
//
// "share" is a running picture, "picture" a single one. "pick" is a picture whose region or colour the person chooses
// on the screen, which is their yes; only a locked screen refuses it. It counts as open until "done" or the end of the
// connection, which without "done" is a no. AppMageOS's own captures never come here. When the connection ends before
// the answer, the question goes away.
// The answer is the person's (humanOnly; Don't share is the default; Escape or no answer in time is a no), for one time:
// nothing is remembered. One question at a time, and a moment of quiet after a no, so that a program can't press on.
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdir, chmod, rm } from "node:fs/promises";
import { QUESTION_MS, showQuestion } from "../../desktop/PersonQuestion.js";
import { serverText } from "../../desktop/serverText.js";

const QUIET_AFTER_NO_MS = 5_000;
const MAX_LINE = 4096;

export function screenShareSocketPath(env = process.env, uid = process.getuid?.()) {
  return path.join(env.XDG_RUNTIME_DIR || `/run/user/${uid}`, "appmage-screen-share", "question.sock");
}

/** A name a program gave itself, as one short line. */
const plain = (value) => String(value || "").replace(/[\p{C}\p{Z}]+/gu, " ").trim().slice(0, 60);

/** The processes a web page's request comes from; the Browser's own question has named the site before. */
const WEB_PROCESSES = new Set(["WebKitWebProcess", "xdg-dbus-proxy"]);

const monitorLabel = ({ name, make, model }) => {
  const known = [make, model].map(plain).filter((part) => part && !/^unknown$/iu.test(part)).join(" ");
  return known ? `${known} (${name})` : name;
};

/** The question, in the person's language: who asks, how far that is known, and what they would see. */
export function screenShareDialog(t, { what, app, program, monitors }) {
  const name = plain(app) || (WEB_PROCESSES.has(program) ? t("a website or web app") : plain(program));
  const known = { app: name };
  const share = what === "share";
  const title = name
    ? t(share ? "Share your screen with {app}?" : "Let {app} take a picture of your screen?", known)
    : t(share ? "Share your screen with an unknown program?" : "Let an unknown program take a picture of your screen?");
  return {
    type: "choice", icon: "warning", humanOnly: true, title,
    message: [
      share ? t("It sees everything on the monitor you share, until it stops.") : t("It gets one picture of everything on the monitor you share."),
      name ? t("This name is not verified: any program can call itself that.") : "",
      plain(app) && plain(program) && plain(app) !== plain(program) ? t("Its program file is {program}.", { program: plain(program) }) : "",
      t("If you did not just ask for this, choose Don't share."),
    ].filter(Boolean).join(" "),
    actions: [
      { id: "deny", label: t("Don't share"), primary: true },
      ...monitors.map((monitor, index) => ({ id: `share-${index}`, label: monitors.length > 1 ? t("Share {monitor}", { monitor: monitorLabel(monitor) }) : t("Share") })),
    ],
  };
}

/** @returns {(request: {what, app, program}) => Promise<string|null>} the monitor to show, or null for no */
export function createScreenSharePrompter(appServer) {
  return async (request, signal) => {
    const monitors = (await (await appServer.getService("OSConfigurationService")).getDisplays()).filter((monitor) => monitor.enabled);
    if (!monitors.length) throw new Error("no monitor");
    if (request.what === "pick") {
      const windows = await appServer.getService("DesktopWindowService");
      if (await windows.isSessionLocked()) throw new Error("the screen is locked");
      return monitors[0].name;
    }
    const t = await serverText(appServer);
    const ended = await showQuestion(appServer, { deadlineMs: QUESTION_MS, signal, props: screenShareDialog(t, { ...request, monitors }) });
    if (ended?.reason !== "action") return null;
    return monitors.find((_, index) => ended.action === `share-${index}`)?.name ?? null;
  };
}

export class ScreenShareQuestions {
  /** @param {{ ask: Function, socketPath: string, now?: () => number, log?: object }} options */
  constructor({ ask, socketPath, now = Date.now, log = null }) {
    Object.assign(this, { ask, socketPath, now, log });
    this.asking = false;
    this.quietUntil = 0;
  }

  async start() {
    const dir = path.dirname(this.socketPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await rm(this.socketPath, { force: true });
    this.server = net.createServer((conn) => this.accept(conn));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, resolve);
    });
    await chmod(this.socketPath, 0o600);
  }

  accept(conn) {
    let buffer = "";
    let handled = false;
    let picked = false;
    const gone = new AbortController();
    const ended = new Promise((resolve) => { conn.on("close", () => { gone.abort(); resolve(); }); });
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    conn.on("data", (chunk) => {
      if (handled) { picked ||= chunk.startsWith("done"); return; }
      buffer += chunk;
      if (buffer.length > MAX_LINE) return conn.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      handled = true;
      let request = null;
      try { request = JSON.parse(buffer.slice(0, end)); } catch { /* refused below */ }
      const pick = async () => { await ended; return picked; };
      this.answer(request, { signal: gone.signal, pick, reply: (answer, last) => conn[last ? "end" : "write"](`${JSON.stringify(answer)}\n`) });
    });
  }

  /** Replies once; for a pick it then waits until the person has chosen, so that no other question comes meanwhile. */
  async answer(request, { signal, pick, reply }) {
    const no = (code) => reply({ t: "deny", code }, true);
    if (request?.t !== "screen-request" || !["share", "picture", "pick"].includes(request.what)) return no("BAD_REQUEST");
    if (this.asking) return no("ALREADY_ASKING");
    if (this.now() < this.quietUntil) return no("NOT_ALLOWED");
    this.asking = true;
    try {
      const monitor = await this.ask({ what: request.what, app: request.app, program: request.program }, signal);
      const yes = typeof monitor === "string" && monitor && !signal.aborted;
      if (yes) reply({ t: "allow", monitor }, request.what !== "pick");
      if (yes && (request.what !== "pick" || await pick())) return;
      this.quietUntil = this.now() + QUIET_AFTER_NO_MS;
      if (!yes) no("NOT_ALLOWED");
    } catch (error) {
      this.log?.warn?.("ScreenShare: the question could not be asked", { error: error?.message });
      no("COULD_NOT_ASK");
    } finally {
      this.asking = false;
    }
  }

  async stop() {
    await new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    await rm(this.socketPath, { force: true }).catch(() => {});
  }
}

/** OSConfigurationService helper: the question's socket, in a person's session only, so never on the login screen. */
export default class ScreenShare {
  constructor(service, { autoStart = true } = {}) {
    Object.assign(this, { service, autoStart, questions: null });
  }

  async onInitialize() {
    if (!this.autoStart || this.questions) return;
    let username = process.env.USER || "";
    try { username = os.userInfo().username || username; } catch { /* no passwd entry */ }
    if (!(process.getuid?.() >= 1000) || username === "greeter") return;
    const { service } = this;
    const ask = createScreenSharePrompter(service?.appServer);
    // A request on the socket belongs to nobody yet; the monitors and the language are the session owner's.
    const questions = new ScreenShareQuestions({ ask: (request, signal) => service.runAsSessionOwner(() => ask(request, signal)), socketPath: screenShareSocketPath(), log: service?.log });
    try {
      await questions.start();
      this.questions = questions;
    } catch (error) {
      service?.log?.warn?.("ScreenShare: could not open the question's socket", { error: error?.message });
    }
  }

  onDestroy() { this.questions?.stop().catch(() => {}); }
}
