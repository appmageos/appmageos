// ui-auth-prompt.js -- `os-cfg ui auth-prompt`: answer the open administrator password dialog on a dev image.
//
// Dev-image tooling so demo recordings and tests do not wait for a person at an admin
// prompt. Behind `just instance auth-prompt` (scripts/just/instance-login.sh), which streams the password the developer
// stored with `just instance set-login-secret` over stdin. See dev-instance-tooling.md.
//
// How it answers: every shell process on a dev image exposes its open native dialogs on a root-only socket
// ($XDG_RUNTIME_DIR/appmage/native-dialogs/<pid>.sock, shell/src/dialog_automation.rs). This picks the user's open
// administrator prompt, then asks the shell to type the password into the dialog's own field and click its own
// Continue button. The attempt then travels the dialog's normal path (page validator ->
// OSElevationRpc.requestElevation -> PAM), and this waits for its outcome: authorized or failed.
//
// Refuses (exit 2) when: not a dev image, no password on stdin, the prompt is for another user, or --expect matches
// none of its action ids (the elevation scopes it asks for). Nothing pending within --wait: exit 3.
// The password is never printed, logged or put in argv; errors are scrubbed of it.

import { access, readdir } from "node:fs/promises";
import net from "node:net";

export const DEV_MARKER = "/usr/lib/appmage/development-mode";
export const POLKIT_ACTION = "org.appmage.os.elevate";
const OPEN = new Set(["pending", "failed"]);
const DONE = new Set(["authorized", "cancelled", "answered", "closed"]);
const USERNAME = /^[a-z_][a-z0-9_-]{0,31}$/u;

export class AuthPromptError extends Error {
  constructor(code, message, exitCode = 2) { super(message); this.code = code; this.exitCode = exitCode; }
}

/** Whether this is a development image (the dev profile's marker file). */
export const isDevImage = () => access(DEV_MARKER).then(() => true, () => false);

export const socketDir = uid => `/run/user/${uid}/appmage/native-dialogs`;

/** Sends one JSON line to a shell's dialog socket and resolves its one-line JSON reply. */
export function socketRequest(path, request, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(path);
    let data = "";
    const timer = setTimeout(() => socket.destroy(new Error("dialog socket timed out")), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", chunk => {
      data += chunk;
      const end = data.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      socket.end();
      try { resolve(JSON.parse(data.slice(0, end))); } catch { reject(new Error("bad reply from the dialog socket")); }
    });
    socket.on("error", error => { clearTimeout(timer); reject(error); });
  });
}

/** Default dependencies: the real sockets of the user's shell processes. */
export function systemDeps({ isDev, uidOf }) {
  return {
    isDev,
    uidOf,
    async sockets(uid) {
      const dir = socketDir(uid);
      const names = await readdir(dir).catch(() => []);
      return names.filter(n => /^\d+\.sock$/u.test(n)).map(n => `${dir}/${n}`);
    },
    request: socketRequest,
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    now: () => Date.now()
  };
}

/** Every dialog the user's shell processes report, each with its socket and the process uid. */
export async function listDialogs(uid, deps) {
  const all = [];
  for (const path of await deps.sockets(uid)) {
    const r = await deps.request(path, { op: "list" }).catch(() => null); // a shell that has gone away
    if (!r?.ok) continue;
    for (const d of r.dialogs ?? []) all.push({ ...d, socket: path, pid: r.pid, processUid: r.uid });
  }
  return all;
}

export const isAdminPrompt = d => Boolean(d?.password && d?.transactional);
export const matchesExpect = (d, expect) => !expect || (d.scopes ?? []).some(s => String(s).includes(expect));

/**
 * The open administrator prompt to answer, or null when none is open. Throws a refusal when the open prompt is for
 * another user or does not ask for the expected action. Several open: the newest.
 */
export function choosePrompt(dialogs, { user, uid, expect }) {
  const open = dialogs.filter(d => isAdminPrompt(d) && OPEN.has(d.state)).sort((a, b) => (b.createdMs ?? 0) - (a.createdMs ?? 0));
  if (!open.length) return null;
  const prompt = open[0];
  if (Number(prompt.processUid) !== Number(uid) || prompt.user !== user) {
    throw new AuthPromptError("WRONG_USER", `the open administrator prompt is for ${prompt.user || "an unnamed user"} (uid ${prompt.processUid}), not ${user}`);
  }
  if (!matchesExpect(prompt, expect)) {
    throw new AuthPromptError("EXPECT_MISMATCH", `the open administrator prompt asks for ${(prompt.scopes ?? []).join(", ") || "no action"}, not ${expect}`);
  }
  return prompt;
}

const summary = (d, result, extra = {}) => ({
  result, dialogId: d.id, actionIds: d.scopes ?? [], polkitAction: POLKIT_ACTION, app: d.appName || null,
  source: d.source || null, user: d.user, attempts: d.attempts ?? 0, ...extra
});

/**
 * @param {{user: string, secret: string, waitMs?: number, expect?: string, outcomeMs?: number}} o
 * @param {{isDev, uidOf, sockets, request, sleep, now}} deps
 */
const READY_MS = 8000;

export async function authPrompt({ user, secret, waitMs = 30000, expect = "", outcomeMs = 45000 }, deps) {
  if (!USERNAME.test(String(user ?? ""))) throw new AuthPromptError("BAD_USER", `invalid user name ${JSON.stringify(user)}`);
  if (!(await deps.isDev())) throw new AuthPromptError("NOT_DEV", "this is not a development image: auth-prompt only answers prompts on dev images");
  if (!secret) throw new AuthPromptError("NO_SECRET", "no password on stdin");
  const uid = await deps.uidOf(user);
  const started = deps.now();
  let prompt = null;
  for (;;) {
    prompt = choosePrompt(await listDialogs(uid, deps), { user, uid, expect });
    if (prompt || deps.now() - started >= waitMs) break;
    await deps.sleep(300);
  }
  if (!prompt) throw new AuthPromptError("NOTHING_PENDING", `no administrator prompt for ${user} within ${Math.round(waitMs / 1000)} s`, 3);
  // The dialog is listed as soon as it is registered, a moment before its page can take the password: the shell
  // answers NOT_READY then and leaves the dialog pending, so try again for a few seconds (2026-12-09 showcase b6).
  let answer;
  for (const answerStarted = deps.now(); ;) {
    answer = await deps.request(prompt.socket, { op: "answer", id: prompt.id, secret });
    if (answer?.code !== "NOT_READY" || deps.now() - answerStarted >= READY_MS) break;
    await deps.sleep(400);
  }
  if (!answer?.ok) throw new AuthPromptError(answer?.code ?? "ANSWER_REFUSED", `the dialog could not be answered (${answer?.code ?? "no reply"})`, 1);
  const answeredAt = deps.now();
  for (;;) {
    await deps.sleep(250);
    const now = (await listDialogs(uid, deps)).find(d => d.id === prompt.id);
    if (!now) return summary(prompt, "failed", { error: "the dialog went away before its outcome was known" });
    if (now.state === "authorized") return summary(now, "authorized");
    if (now.state === "failed") return summary(now, "failed", { error: now.error || "Authentication failed." });
    if (DONE.has(now.state)) return summary(now, "failed", { error: `the dialog was ${now.state}` });
    if (deps.now() - answeredAt >= outcomeMs) return summary(now, "failed", { error: `no outcome within ${Math.round(outcomeMs / 1000)} s (state ${now.state})` });
  }
}

/** What a shot list's `auth` step waits for: an authorized admin prompt matching `expect`, created since `since`. */
export function authorizedSince(dialogs, { expect, since, seen = new Set() }) {
  const ours = dialogs.filter(d => isAdminPrompt(d) && matchesExpect(d, expect) && (d.createdMs ?? 0) >= since && !seen.has(d.id));
  return {
    authorized: ours.find(d => d.state === "authorized") ?? null,
    failed: ours.find(d => d.state === "failed") ?? null
  };
}

/** Removes every occurrence of the secret from a message (belt and braces: nothing above puts it in one). */
export const scrub = (text, secret) => (secret ? String(text).split(secret).join("***") : String(text));
