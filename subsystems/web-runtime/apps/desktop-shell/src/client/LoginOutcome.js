// What the login screen says while signing in and when it fails (first-run spec §1
// "First login" and §4). The native greeter (shell/src/login.rs) only ever reports a failure, by
// calling window.__appmageLoginFailed(message) with greetd.rs's error string; a success closes the
// greeter window. So "Incorrect password" is shown only when PAM said so (greetd error_type
// auth_error with PAM's "Authentication failure"), never because time passed.

// The first sign-in opens the encrypted home and runs first-time setup; that can take a while.
export const LOGIN_SLOW_AFTER_MS = 30_000;

/** greetd.rs failure strings: "<stage>: <error_type> - <description>" or a transport error. */
export function parseGreeterFailure(raw) {
  const text = String(raw ?? "");
  const match = /^(Auth failed|Session creation failed|Failed to start session): (\S+) - ([\s\S]*)$/u.exec(text);
  if (match) {
    const stage = { "Auth failed": "auth", "Session creation failed": "create", "Failed to start session": "start" }[match[1]];
    return { stage, errorType: match[2], description: match[3].trim() };
  }
  if (/^Unexpected response (during auth|starting session)/u.test(text)) return { stage: /starting/u.test(text) ? "start" : "auth", errorType: "unexpected", description: "" };
  return { stage: "transport", errorType: "", description: text };
}

/** Maps a greeter failure to a reason code; wrongPassword only when PAM rejected the password. */
export function loginFailureReason(raw) {
  const { stage, errorType, description } = parseGreeterFailure(raw);
  const desc = description.toLowerCase();
  if (stage === "transport") return { code: "service-unavailable", wrongPassword: false };
  if (stage === "start") return { code: "session-start-failed", wrongPassword: false };
  if (/already being configured|session is already/u.test(desc)) return { code: "busy", wrongPassword: false };
  if (/maximum number of retries|too many|locked/u.test(desc)) return { code: "too-many-attempts", wrongPassword: false };
  if (/expired/u.test(desc)) return { code: "account-expired", wrongPassword: false };
  if (/not known|unknown user|no such user|user unknown/u.test(desc)) return { code: "unknown-user", wrongPassword: false };
  if (errorType === "auth_error" && (/authentication failure|auth(entication)? failed|incorrect|invalid credentials/u.test(desc) || !desc)) {
    return { code: "wrong-password", wrongPassword: true };
  }
  if (stage === "auth" || stage === "create") return { code: "account-unavailable", wrongPassword: false };
  return { code: "sign-in-failed", wrongPassword: false };
}

/** The translated sentence for a reason code: each problem has its own words and next step. */
export function loginFailureText(code, t) {
  switch (code) {
    case "wrong-password": return t("Incorrect password. Please try again.");
    case "too-many-attempts": return t("Too many attempts. Wait a few minutes, then try again.");
    case "account-expired": return t("This account has expired. Ask the computer's administrator to renew it.");
    case "unknown-user": return t("This account was not found on this computer. Choose another account.");
    case "account-unavailable": return t("Your account could not be opened. Try again, or restart the computer.");
    case "session-start-failed": return t("Your password was accepted, but the desktop could not start. Try again, or restart the computer.");
    case "service-unavailable": return t("The sign-in service is not responding. Restart the computer and try again.");
    case "busy": return t("A sign-in is already in progress. Wait a moment, then try again.");
    default: return t("Signing in did not work. Try again, or restart the computer.");
  }
}

/** How long the page waits for that reset: longer than the server waits for root (180 s, HomedUserService). */
export const PASSWORD_RESET_WAIT_MS = 190_000;

/** Why "Forgot password" with the recovery key did not end well, by the code of SystemRpc.resetPasswordWithRecoveryKey. */
export function passwordResetFailureText(code, t) {
  switch (code) {
    // Without an answer nobody knows whether root set it.
    case "RPC_TIMEOUT":
    case "TRANSPORT_DISCONNECTED":
    case "CHANGE_NOT_CONFIRMED": return t("Your new password may already be set. Close this and try to sign in with it first. If that doesn't work, reset it again.");
    case "BadSecret": return t("That recovery key doesn't open this computer's drive.");
    case "RateLimited": return t("Too many attempts. Wait a few minutes, then try again.");
    case "Busy": return t("This account is busy. Try again in a moment.");
    case "NotAuthorized": return t("Only an administrator's password can be reset with this computer's recovery key, from the login screen.");
    case "NotEncrypted": return t("This computer isn't encrypted, so it has no recovery key.");
    case "InvalidArgument": return t("That isn't a recovery key.");
    default: return t("The password could not be reset. Try again.");
  }
}

export function signingInText(t) {
  return t("Signing in, setting up your account…");
}

export function slowSignInText(t) {
  return t("Still signing in. The first sign-in sets up your account and can take a few minutes. If nothing changes, try again.");
}

/** A failed first-boot setup from OSConfigurationRpc.getFirstBootStatus, or null. */
export function firstBootFailure(status) {
  if (!status || status.state !== "failed") return null;
  return { source: status.source === "provisioning" ? "provisioning" : "firstboot", code: typeof status.code === "string" ? status.code : "unknown" };
}

export function firstBootFailureText(failure, t) {
  if (!failure) return "";
  if (failure.source === "provisioning") return t("Setting up this computer for your organization did not finish. Restart the computer to try again.");
  const code = failure.code;
  if (code === "install-incomplete" || code.startsWith("provision-")) {
    return t("The installation did not finish setting up this computer. Install AppMageOS again from the USB drive.");
  }
  if (code === "installed-home-not-found" || code === "uid-taken" || code.startsWith("storage-")) {
    return t("Your account's storage could not be prepared. Restart the computer to try again.");
  }
  return t("Setting up this computer for first use did not finish. Restart the computer to try again.");
}

/**
 * One sign-in attempt: pending until the native greeter reports a failure (the window closes on
 * success). After slowAfterMs it reports "slow" once; it never turns time into a wrong password.
 */
export class LoginAttempt {
  // The defaults are wrappers, not the bare globals: start() calls this.setTimer(...), and WebKit
  // throws (TypeError, "Can only call Window.setTimeout on instances of Window") when
  // window.setTimeout runs with a LoginAttempt as `this`. Every sign-in failed that way.
  constructor({ onSlow, onFailed, slowAfterMs = LOGIN_SLOW_AFTER_MS,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) } = {}) {
    Object.assign(this, { onSlow, onFailed, slowAfterMs, setTimer, clearTimer });
    this.pending = false;
    this.timer = null;
  }

  start() {
    this.cancel();
    this.pending = true;
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (this.pending) this.onSlow?.();
    }, this.slowAfterMs);
  }

  /** Called by window.__appmageLoginFailed; ignored when no attempt is pending. */
  fail(raw) {
    if (!this.pending) return null;
    this.cancel();
    const reason = loginFailureReason(raw);
    this.onFailed?.(reason);
    return reason;
  }

  cancel() {
    this.pending = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }
}
