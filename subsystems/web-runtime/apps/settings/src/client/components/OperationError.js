/**
 * A failure whose words were written for the person: a page throws it inside
 * `shell.runPanelOperation(...)` with its own translated sentence, and the status line shows that
 * sentence. Every other error is only logged, because its text comes from a program and may be
 * English, technical or hold a path.
 */
export class PersonError extends Error {
  constructor(message, { code, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "PersonError";
    if (code) this.code = code;
  }
}

/** A change that was stored but is not in force: its sentence says itself what became of the change. */
const saysItself = (error) => error instanceof PersonError && error.code === "SETTINGS_NOT_APPLIED";

/** What the status line says when a change was not saved. */
export const notSavedText = (error, t) => (saysItself(error) ? error.message : error instanceof PersonError ? t("Couldn't save: {reason}", { reason: error.message })
  : failureText(error, t("Could not save that change."), t));

/** The status line for a failed operation. `prefix` says what failed, already translated. */
export function failureText(error, prefix, t) {
  if (saysItself(error)) return error.message;
  const what = String(prefix || "").trim().replace(/[.:!]+$/u, "");
  return error instanceof PersonError ? `${what}: ${error.message}` : t("{what}. Try again in a moment.", { what });
}
