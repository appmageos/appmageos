// The signed-in person's own login password, checked by the one verifier, PAM (appmage-pam-auth, service
// "polkit-1"), as the person: never by the gateway, never for another account. Used by the lock screen, the
// password change, Wallet and "Show recovery code".
//
// The password goes to the helper on stdin, never in argv (readable by every process through /proc). The helper's
// output is never kept or logged: it can name the account or echo input.
//
// Wrong answers are counted for the account across every place that asks (privilege-elevation-and-root-execution.md,
// "A person's own password"). A wait always ends by itself, so nobody is locked out for good, and
// it is measured from the computer's start, so setting the clock neither ends nor lengthens it.
import { Logger, childEnvironment, childInput, sinceStart } from "../../../../user-session-server/src/runtime-kit/index.js";
import { spawn } from "node:child_process";

const defaultLog = Logger.getLogger("own-password");
export const PASSWORD_HELPER = "/usr/bin/appmage-pam-auth";
const HELPER_TIMEOUT_MS = 25_000;
const FREE_ATTEMPTS = 5;
const FIRST_WAIT_MS = 15_000;
const LONGEST_WAIT_MS = 300_000;
const FORGET_MS = 15 * 60_000;

/** Run the helper with the password on stdin; resolves {code}. */
function runHelper(file, args, { input, timeoutMs = HELPER_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code }); } };
    const child = spawn(file, args, { env: childEnvironment(), stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(124); }, timeoutMs);
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code ?? 1));
    childInput(child).end(input);
  });
}

/** Counts wrong answers per account and checks one password of an account at a time. */
export class PasswordAttempts {
  constructor({ now = sinceStart } = {}) { this.now = now; this.accounts = new Map(); }

  /** Seconds until this account may be asked again; 0 when now. */
  waitSeconds(username) {
    return Math.max(0, Math.ceil(((this.accounts.get(username)?.until || 0) - this.now()) / 1000));
  }

  async check(username, verify) {
    const account = this.accounts.get(username) || { wrong: 0, last: 0, until: 0, turn: Promise.resolve() };
    this.accounts.set(username, account);
    const before = account.turn;
    let next;
    account.turn = new Promise((resolve) => { next = resolve; });
    await before;
    try {
      const wait = this.waitSeconds(username);
      if (wait) throw Object.assign(new Error(`Too many attempts. Try again in ${wait} seconds.`), { code: "TOO_MANY_ATTEMPTS", retryAfterSeconds: wait });
      const right = await verify();
      if (right) { account.wrong = 0; return true; }
      const now = this.now();
      if (now - account.last > FORGET_MS) account.wrong = 0;
      account.last = now;
      account.wrong += 1;
      if (account.wrong >= FREE_ATTEMPTS) account.until = now + Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (account.wrong - FREE_ATTEMPTS));
      return false;
    } finally { next(); }
  }
}

const sessionAttempts = new PasswordAttempts();

/** Whether PASSWORD is the signed-in person's own. Throws TOO_MANY_ATTEMPTS during a wait and
 * PASSWORD_CHECK_UNAVAILABLE when PAM gave no answer: neither says the password is wrong. */
export async function verifyOwnPassword(appServer, password, { run = runHelper, attempts = sessionAttempts, log = defaultLog } = {}) {
  if (typeof password !== "string" || !password || password.includes("\0")) return false;
  const identity = await appServer.getService("OSIdentityService");
  const username = identity.getCurrentUser().username;
  return attempts.check(username, async () => {
    const { code } = await run(PASSWORD_HELPER, [username], { input: password });
    if (code === 0) return true;
    log.warn(`Password check did not pass (exit ${Number(code) || 0})`);
    if (code === 1) return false;
    throw Object.assign(new Error("The password couldn't be checked. Try again."), { code: "PASSWORD_CHECK_UNAVAILABLE" });
  });
}
