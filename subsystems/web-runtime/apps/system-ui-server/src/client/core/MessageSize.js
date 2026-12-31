/** The most one message to the server may hold, in bytes (the gateway's MAX_FRAME_BYTES). */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Is this message more than the gateway takes? A character is at most three bytes, so most need no counting. */
export const tooLarge = (text) => text.length * 3 > MAX_MESSAGE_BYTES && new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES;

export function tooLargeText() {
  const t = (key) => globalThis.translationManager?.t?.(key) || key;
  return t("This is too much to send at once. Choose less and try again.");
}
