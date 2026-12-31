/**
 * The Exec line of a desktop entry as a program and its arguments, by the Desktop Entry Specification: no shell
 * reads it, so a file's name or an address is always one argument, also where the entry quotes the field code.
 */

import { serverText } from "../desktop/serverText.js";

const STRING_ESCAPES = { s: " ", n: "\n", t: "\t", r: "\r", "\\": "\\" };

/** The words of an Exec line, quotes and escapes resolved. Throws when a quote is not closed. */
export function execWords(line) {
  // First the escapes of a desktop entry's string, then the quoting of Exec.
  const text = String(line || "").replace(/\\([sntr\\])/gu, (_all, c) => STRING_ESCAPES[c]);
  const words = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null; else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && /["`$\\]/u.test(text[i + 1] || "")) word += text[i += 1];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if (/\s/u.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + (c === "\\" && i + 1 < text.length ? text[i += 1] : c);
    }
  }
  if (quote) throw Object.assign(new Error("The command of this app is not valid: a quote is not closed."), { code: "INVALID_EXEC" });
  if (word !== null) words.push(word);
  return words;
}

/**
 * The program and arguments that start LINE, with FILE (a path or an address) where the entry asks for one, or at
 * the end. Without a file its field codes, and the markers Flatpak puts around them, are left out; the codes the
 * specification has withdrawn (%d %D %n %N %v %m) always are.
 */
export function execCommand(line, file = null) {
  const given = file !== null && file !== undefined && file !== "";
  let placed = false;
  const words = execWords(line);
  const argv = [];
  for (let i = 0; i < words.length; i += 1) {
    if (!given && /^@@u?$/u.test(words[i]) && /^%[fFuU]$/u.test(words[i + 1] || "") && words[i + 2] === "@@") { i += 2; continue; }
    const word = words[i].replace(/%([fFuUickdDnNvm%])/gu, (_all, code) => {
      if (code === "%") return "%";
      if (!given || !/[fFuU]/u.test(code)) return "";
      placed = true;
      return String(file);
    });
    if (word || !words[i]) argv.push(word);
  }
  if (!argv[0]) throw Object.assign(new Error("This app has no command to start."), { code: "INVALID_EXEC" });
  if (given && !placed) argv.push(String(file));
  // NAME=value before the program is not in the specification; entries people wrote themselves have it.
  return /^[A-Za-z_]\w*=/u.test(argv[0]) ? ["env", ...argv] : argv;
}

/** execCommand for an app the person starts: a line that can't be read is said in their language, with the app's name. */
export async function appCommand(appServer, app, line, file = null) {
  try {
    return execCommand(line, file);
  } catch (error) {
    if (error.code !== "INVALID_EXEC") throw error;
    const t = await serverText(appServer);
    throw Object.assign(new Error(t("{app} can't be started: the command it was installed with is not valid.", { app: app.name || app.id }), { cause: error }), { code: "INVALID_EXEC" });
  }
}
