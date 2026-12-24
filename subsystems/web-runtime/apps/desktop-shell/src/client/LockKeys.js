// What the lock page does with keys besides typing in the password field.
//
// Super + a key types nothing: our WebKit reports Super as a key of its own and leaves metaKey false on the next
// one, so Super+L (a habit, also when already locked) would put an "l" into the password.
// A character typed while something else has the focus goes into the field, not nowhere.
// Nothing is pasted or dropped: the clipboard belongs to the locked session. A paste would show how long its text is
// and let anybody try it as the password.

/** Super blocks typing this long at most: a release that never arrives must not leave the field without keys. */
const SUPER_MS = 2_000;
const SUPER = /^(?:OS|Meta)(?:Left|Right)$/u;

/** Returns the function that stops following. */
export function followLockKeys(target, input, { now = () => performance.now() } = {}) {
  let superAt = -Infinity;
  const down = (event) => {
    if (SUPER.test(event.code)) { superAt = now(); return; }
    if (now() - superAt < SUPER_MS) {
      event.preventDefault();
      input.focus();
      return;
    }
    // Space and Enter press the focused button; a combination is no text.
    if (event.key?.length !== 1 || event.key === " " || event.ctrlKey || event.altKey) return;
    if (event.target !== input && !input.disabled) input.focus();
  };
  const up = (event) => { if (SUPER.test(event.code)) superAt = -Infinity; };
  // not-a-text-field: the lock page's one field is `input`; its own keys are stopped only while Super is held
  target.addEventListener("keydown", down, true);
  target.addEventListener("keyup", up, true);
  return () => { target.removeEventListener("keydown", down, true); target.removeEventListener("keyup", up, true); };
}

const FROM_OUTSIDE = new Set(["insertFromPaste", "insertFromPasteAsQuotation", "insertFromDrop", "insertFromYank"]);

/** Returns the function that allows it again. */
export function refusePaste(target) {
  const refuse = (event) => event.preventDefault();
  // Middle click and the keyboard reach the field in different ways; all of them ask with beforeinput.
  const insert = (event) => { if (FROM_OUTSIDE.has(event.inputType)) event.preventDefault(); };
  const heard = { paste: refuse, drop: refuse, dragover: refuse, beforeinput: insert };
  for (const [type, listener] of Object.entries(heard)) target.addEventListener(type, listener, { capture: true });
  return () => { for (const [type, listener] of Object.entries(heard)) target.removeEventListener(type, listener, { capture: true }); };
}
