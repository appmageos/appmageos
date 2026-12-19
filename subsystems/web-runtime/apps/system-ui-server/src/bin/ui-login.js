// ui-login.js -- `os-cfg ui login`: log a user in through the real login screen.
//
// Development tooling so agents can get past a reboot or logout on dev instances
// without a person at the keyboard. It drives the same greeter page a person uses
// (the `login` UI Controller surface), through the native greeter bridge that
// performs real PAM authentication -- never a mock transition, never autologin.
//
// Secret handling: the password arrives on stdin (the host keeps it in an ignored
// file under .runtime/dev-login/ and streams it in), travels only inside the
// runBatch RPC to the greeter page, and is never printed: results carry `***`.
//
// Order of work:
//   1. A desktop session already open for this user -> done (idempotent).
//      Another user's desktop open -> refuse, or with `switchUser` log them out
//      through the OS's own logout (DesktopSessionRpc.requestAction "logout").
//   2. Wait for the greeter's `login` surface; confirm the native bridge exists
//      and pick the user in the user picker; verify the pick before typing.
//   3. Type the password and submit in the same batch.
//   4. Success = a seat0 wayland `user` session for that user AND its desktop
//      surface ready. The greeter shows "incorrect password" 3 s after submitting
//      while a slow unlock (systemd-homed) is still running, so a shown error only
//      fails the login if no session appears within a grace period after it.

export const DESKTOP_SESSION = Object.freeze({ seat: "seat0", type: "wayland", cls: "user" });
const USERNAME = /^[a-z_][a-z0-9_-]{0,31}$/u;
const ERROR_GRACE_MS = 12000;

export class UiLoginError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Desktop (graphical, seat0) sessions from `loginctl show-session` records. */
export function desktopSessions(sessions) {
  return sessions.filter(s => s.seat === DESKTOP_SESSION.seat && s.type === DESKTOP_SESSION.type
    && s.cls === DESKTOP_SESSION.cls && s.state !== "closing");
}

/** Parses `loginctl show-session -p Id -p Name -p Class -p Type -p State -p Seat` blocks separated by blank lines. */
export function parseShowSession(text) {
  const keys = { Id: "id", Name: "name", Class: "cls", Type: "type", State: "state", Seat: "seat" };
  return String(text).split(/\n\s*\n/u).map(block => {
    const record = {};
    for (const line of block.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0 && keys[line.slice(0, eq)]) record[keys[line.slice(0, eq)]] = line.slice(eq + 1).trim();
    }
    return record;
  }).filter(r => r.id);
}

// Runs in the greeter page: real bridge present, user offered, user picked.
export function selectUserCode(user) {
  return `
const user = ${JSON.stringify(user)};
if (!window.webkit?.messageHandlers?.greeter) throw new Error("NO_GREETER_BRIDGE: this login page cannot authenticate (no native greeter bridge)");
const field = document.querySelector("#login-username-input");
if (!field) throw new Error("NO_LOGIN_FORM: login form not rendered");
if (field.value !== user) {
  const item = [...document.querySelectorAll(".os-user-item")].find(el => el.dataset.username === user);
  if (!item) throw new Error("USER_NOT_OFFERED: " + user + " is not in the login screen's user list");
  item.click();
}
if (field.value !== user) throw new Error("USER_NOT_SELECTED: picker shows " + field.value);
return { selected: field.value };`;
}

export const LOGIN_MESSAGE_CODE = `
const m = document.querySelector(".os-login-message");
return { error: Boolean(m?.classList.contains("error")), text: m?.textContent?.trim() || "" };`;

export function loginSteps(user, password) {
  return [
    { action: "wait", selector: "#login-password-input", state: "visible", timeout: 15000 },
    { action: "eval", code: selectUserCode(user) },
    { action: "type", selector: "#login-password-input", value: password },
    { action: "click", selector: ".os-login-card button[type='submit']" },
  ];
}

/** Error text of a failed batch step, with any secret removed. */
function stepError(result, password) {
  const failed = result?.results?.find(step => !step.ok);
  const text = String(failed?.error || result?.error || "login batch failed");
  return password ? text.split(password).join("***") : text;
}

/**
 * @param {{user: string, password: string, timeoutMs?: number, switchUser?: boolean}} options
 * @param {{sessions: () => Promise<object[]>, uidOf: (name: string) => number, rpc: Function,
 *          waitReady: (uid: number, surface: string, timeoutMs: number) => Promise<object>,
 *          now?: () => number, sleep?: (ms: number) => Promise<void>}} deps
 */
export async function uiLogin({ user, password, timeoutMs = 90000, switchUser = false }, deps) {
  const now = deps.now || Date.now;
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  if (!USERNAME.test(String(user || ""))) throw new UiLoginError("INVALID_USER", `Not a valid user name: ${user}`);
  if (!password) throw new UiLoginError("NO_PASSWORD", "No password on stdin");
  const deadline = now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - now());
  const readyDesktop = async () => {
    const uid = deps.uidOf(user);
    const desktop = await deps.waitReady(uid, "desktop", Math.min(120000, remaining()));
    return { uid, desktop: desktop?.controllerInstanceId || desktop?.instanceId || "desktop" };
  };

  let open = desktopSessions(await deps.sessions());
  if (open.some(s => s.name === user)) return { ok: true, user, alreadyLoggedIn: true, ...(await readyDesktop()) };
  const others = open.filter(s => s.name !== user);
  if (others.length) {
    const names = [...new Set(others.map(s => s.name))].join(", ");
    if (!switchUser) throw new UiLoginError("OTHER_USER_LOGGED_IN", `${names} is logged in; pass --switch to log them out first (unsaved work in their apps is lost)`);
    for (const name of new Set(others.map(s => s.name))) {
      await deps.rpc(deps.uidOf(name), "DesktopSessionRpc.requestAction", { action: "logout" }, 15000);
    }
    while (desktopSessions(await deps.sessions()).length) {
      if (now() >= deadline) throw new UiLoginError("LOGOUT_TIMEOUT", `${names} did not log out in time`);
      await sleep(500);
    }
  }

  const greeter = deps.uidOf("greeter");
  await deps.waitReady(greeter, "login", Math.min(120000, remaining()));
  const batch = await deps.rpc(greeter, "UiControllerRpc.runBatch",
    { surface: "login", steps: loginSteps(user, password), timeout: 20000 }, 25000);
  if (!batch?.ok) throw new UiLoginError("LOGIN_FORM_FAILED", stepError(batch, password));

  let errorSince = null, errorText = "";
  while (now() < deadline) {
    if (desktopSessions(await deps.sessions()).some(s => s.name === user)) {
      return { ok: true, user, alreadyLoggedIn: false, ...(await readyDesktop()) };
    }
    try {
      const probe = await deps.rpc(greeter, "UiControllerRpc.runBatch",
        { surface: "login", steps: [{ action: "eval", code: LOGIN_MESSAGE_CODE }], timeout: 3000 }, 5000);
      const message = probe?.results?.[0]?.value;
      if (message?.error) { errorSince ??= now(); errorText = message.text; } else errorSince = null;
    } catch { /* the greeter goes away while the session starts */ }
    if (errorSince !== null && now() - errorSince > ERROR_GRACE_MS) {
      throw new UiLoginError("LOGIN_REJECTED", `Login rejected: ${errorText || "authentication failed"}`);
    }
    await sleep(1000);
  }
  throw new UiLoginError("LOGIN_TIMEOUT", `No desktop session for ${user} within ${Math.round(timeoutMs / 1000)} s`);
}
