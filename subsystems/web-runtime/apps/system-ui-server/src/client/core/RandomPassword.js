// The one maker of new passwords: Wallet's dialog and the Assistant's `secrets generate`.
// Characters come from the system's random source (Web Crypto), each equally likely. Letters and
// digits that look alike (I, l, 1, O, 0) are left out, so a password can be typed from a screen.
const LETTERS_AND_DIGITS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const SYMBOLS = "-_.:!@#%+=";

export const PASSWORD_LENGTHS = Object.freeze([12, 16, 20, 24, 32]);

export function randomPassword(length = 20, symbols = true) {
  const alphabet = LETTERS_AND_DIGITS + (symbols ? SYMBOLS : ""), fair = 256 - (256 % alphabet.length);
  // Sites ask for one of each kind: a password that happens to lack one is made again, whole.
  const kinds = [/[A-Z]/u, /[a-z]/u, /[0-9]/u, ...(symbols ? [/[^A-Za-z0-9]/u] : [])];
  for (;;) {
    let made = "";
    while (made.length < length) {
      for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(64))) {
        if (byte < fair && made.length < length) made += alphabet[byte % alphabet.length];
      }
    }
    if (length < 12 || kinds.every(kind => kind.test(made))) return made;
  }
}
