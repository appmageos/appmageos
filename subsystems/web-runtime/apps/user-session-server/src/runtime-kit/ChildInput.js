// The input of a program the server started. A program may end, or close its input, before it has read everything; the
// write then fails with an "error" event on the stream. One that nobody listens to is an uncaught error, not a failure of
// the call that wrote.
// scripts/check-child-input.mjs fails the build on `.stdin` of a program used without this.
// Rule: privilege-elevation-and-root-execution.md, "Writing to a started program".
const watched = new WeakSet();

/**
 * CHILD's input stream, safe to write to and to close; undefined when it has none. ONERROR(error) hears of an input that
 * was not taken. Without it the program's exit has to say what went wrong, so the caller must look at that.
 */
export function childInput(child, onError = null) {
  const input = child?.stdin;
  if (!input) return undefined;
  if (!watched.has(input)) {
    watched.add(input);
    input.on?.("error", () => {});
  }
  if (onError) input.on?.("error", onError);
  return input;
}
