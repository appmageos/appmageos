// What a shell line runs, for the permission check (security review 2026-12-17).
//
// Two readings of the same line, for two purposes:
// - PLAIN is a small grammar in which the commands below and the ones bash runs are the same. Only a line
//   in it can be covered without the person: by a wildcard rule, a saved permission or an allowance.
// - The commands are read as well as possible for every line, so a deny or ask rule sees as much as it can.
// tests/shell-line-against-bash.test.js compares both with bash itself.
import path from "node:path";
import { hasHiddenControl } from "./VisibleText.js";

// A plain word, '…', or "…" without $, ` and \. Outside quotes: letters, digits, common signs and ~ for the
// home folder. Every other character (\ $ * ? # & < > ( ) { } [ ] ! and a tab) makes the line not plain.
const WORD = String.raw`(?:[\w@%+=:,.\/^\-\p{L}\p{M}\p{N}]|~(?=[\/ ;\|\n]|$)|(?<=\w)~|'[^']*'|"[^"$\x60\\]*")+`;
const COMMAND = String.raw`${WORD}(?: +(?:${WORD}|2>&1|>\/dev\/null))*`;
const PLAIN = new RegExp(String.raw`^[ \n]*${COMMAND}(?: *(?:;|&&|\|\|?|\n)[ \n]*${COMMAND})* *(?:[;\n][ \n]*)?$`, "u");

/** Whether the line is in the small grammar above. Nothing else is ever covered by a pattern. */
export const isPlainLine = (line) => !hasHiddenControl(line) && PLAIN.test(String(line ?? ""));

/** The line without the blanks around it, byte for byte otherwise: what an exact approval compares. */
export function bareLine(line) {
  const text = String(line ?? "");
  const blank = (at) => text[at] === " " || text[at] === "\n";
  let start = 0;
  let end = text.length;
  while (start < end && blank(start)) start += 1;
  while (end > start && blank(end - 1)) end -= 1; // not a regular expression: /[ \n]+$/ takes minutes on a long run of blanks
  const bare = text.slice(start, end);
  return bare.endsWith("\\") ? text.slice(start) : bare; // `a \ ` ends in an escaped space
}

const WRAPPERS = new Set(["sudo", "doas", "pkexec", "env", "nice", "nohup", "timeout", "xargs", "watch", "time", "stdbuf", "setsid", "su", "runuser", "chroot", "unshare", "nsenter", "flock", "exec", "eval", "command", "builtin", "coproc", "ionice", "taskset", "strace", "ltrace"]);
const INTERPRETERS = /^(?:sh|bash|zsh|dash|ksh|fish|python[0-9.]*|node|bun|deno|perl|ruby|php|lua|awk|gawk|osascript)$/u;
const INLINE_CODE_FLAGS = new Set(["-c", "-e", "--eval", "-E", "--command", "-p", "--print"]);
const ANSI_ESCAPES = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** The text of $'…' starting after its quote, and where it ends. */
function ansiQuoted(src, from) {
  let text = "";
  let i = from;
  for (; i < src.length && src[i] !== "'"; i += 1) {
    if (src[i] !== "\\" || i + 1 >= src.length) { text += src[i]; continue; }
    const code = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/u.exec(src.slice(i + 1, i + 10));
    if (code) {
      const point = code[4] ? Number.parseInt(code[4], 8) & 0xff : Number.parseInt(code[1] || code[2] || code[3], 16);
      text += point <= 0x10ffff ? String.fromCodePoint(point) : "";
      i += code[0].length;
    } else { i += 1; text += ANSI_ESCAPES[src[i]] ?? (/[\\'"?]/u.test(src[i]) ? src[i] : `\\${src[i]}`); } // bash keeps the \ of one it does not know
  }
  return { text, end: i };
}

/** Where a bracketed part ends: the index of the closing `close` for the `open` before `from`. Quotes are skipped. */
function closing(src, from, open, close) {
  let depth = 1;
  for (let i = from; i < src.length; i += 1) {
    const c = src[i];
    if (c === "\\") i += 1;
    else if (c === "'" || c === "\"") {
      for (i += 1; i < src.length && src[i] !== c; i += 1) if (c === "\"" && src[i] === "\\") i += 1;
    } else if (c === open) depth += 1;
    else if (c === close && (depth -= 1) === 0) return i;
  }
  return src.length;
}

/**
 * The simple commands of a shell line. Each is { argv, text, allowable, why }: `allowable` is false for
 * what an allow rule may never cover by pattern -- every command of a line that is not plain, wrappers
 * (sudo, env, xargs ...), interpreters running inline code (bash -c, python -c, node -e) and variables set
 * for the command. Those still match deny and ask rules; so do the commands inside $(…), `…` and (…).
 * `later` holds the indexes in argv of the words that the shell still changes before the command gets them ($x, $(…),
 * *, {a,b}, ~name); it is absent when argv is what the command gets. What such a word says is not known yet: a check
 * that needs it asks the person. This is the only place that decides it (tests/words-known-later.test.js).
 * `parsed` is false when a quote is left open.
 */
export function parseCommandLine(line, depth = 0) {
  const src = String(line ?? "");
  const plain = depth === 0 && isPlainLine(src);
  const commands = [];
  const inner = []; // the text inside substitutions and subshells
  let tokens = [];
  let token = "";
  let hasToken = false;
  let quoted = false;
  let later = false; // the shell still changes this word
  let bracket = false, brace = -1; // an unquoted [ in it; where its last unquoted { stands
  let laters = [];
  let substitution = false;
  let redirect = null;
  let files = []; // what the redirections name
  let target = false; // the next word is a redirection's file
  let open = false;
  const flushToken = () => {
    if (!hasToken) return;
    if (target) { redirect += token; files.push(token); target = false; } else { if (later) laters.push(tokens.length); tokens.push(token); }
    token = ""; hasToken = false; quoted = false; later = false; bracket = false; brace = -1;
  };
  const flushCommand = () => {
    flushToken();
    // A redirection on its own is a command too: `>file` empties the file.
    if (tokens.length || redirect) commands.push(describe(tokens, laters, files, plain ? null : substitution ? "command substitution" : redirect ? `redirection (${redirect})` : "not a plain command line"));
    tokens = []; laters = []; files = []; substitution = false; redirect = null; target = false;
  };
  const add = (text) => { token += text; hasToken = true; };
  // $(…), ${…}, $'…' and `…`, inside double quotes or outside. Returns the index of its last character, or -1.
  const expansion = (i, inQuotes) => {
    const next = src[i + 1];
    if (src[i] === "`") {
      later = true;
      let end = i + 1;
      while (end < src.length && src[end] !== "`") end += src[end] === "\\" ? 2 : 1;
      substitution = true; inner.push(src.slice(i + 1, end).replace(/\\([`\\$])/gu, "$1")); add(src.slice(i, end + 1));
      return end;
    }
    if (next === "(" || next === "{") {
      later = true;
      const end = closing(src, i + 2, next, next === "(" ? ")" : "}");
      const body = src.slice(i + 2, end);
      if (next === "(") substitution = true;
      if (next === "(" || /[`(]/u.test(body)) inner.push(body);
      add(src.slice(i, end + 1));
      return end;
    }
    if (next === "'" && !inQuotes) {
      const { text, end } = ansiQuoted(src, i + 2);
      if (end >= src.length) open = true;
      add(text); quoted = true;
      return end;
    }
    if (/[\w@*#?$!\-[]/u.test(next || "") || (next === "\"" && !inQuotes)) later = true; // $name, $1, $?, $[…], $"…"
    return -1;
  };
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === "\\") {
      if (src[i + 1] === "\n") i += 1; // a continued line: bash reads it as if neither were there
      else { add(src[i += 1] ?? "\\"); quoted = true; }
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) { open = true; break; }
      add(src.slice(i + 1, end)); quoted = true; i = end; continue;
    }
    if (c === "\"") {
      hasToken = true; quoted = true;
      for (i += 1; i < src.length && src[i] !== "\""; i += 1) {
        if (src[i] === "\\" && src[i + 1] === "\n") i += 1;
        else if (src[i] === "\\" && /[$`"\\]/u.test(src[i + 1] || "")) token += src[i += 1];
        else if (src[i] === "$" || src[i] === "`") { const end = expansion(i, true); if (end < 0) token += src[i]; else i = end; }
        else token += src[i];
      }
      if (i >= src.length) open = true;
      continue;
    }
    // A comment runs to the end of its line; a quote inside it opens nothing.
    if (c === "#" && !hasToken) { while (i + 1 < src.length && src[i + 1] !== "\n") i += 1; continue; }
    if (c === "$" || c === "`") { const end = expansion(i, false); if (end < 0) add(c); else i = end; continue; }
    if ((c === "<" || c === ">") && src[i + 1] === "(") {
      const end = closing(src, i + 2, "(", ")");
      substitution = true; later = true; inner.push(src.slice(i + 2, end)); add(src.slice(i, end + 1)); i = end; continue;
    }
    // A subshell, or the definition of a function: `git () (other program)`.
    if (c === "(" || c === ")") {
      const end = c === "(" ? closing(src, i + 1, "(", ")") : i;
      if (tokens.length) later = true;
      substitution = true; if (c === "(") inner.push(src.slice(i + 1, end)); add(src.slice(i, end + 1)); i = end; continue;
    }
    if (c === "<" || c === ">" || (c === "&" && src[i + 1] === ">")) {
      const op = /^(?:&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)/u.exec(src.slice(i, i + 3))[0];
      // A number right before it is the stream; any other word is the command's own (`./program>file`).
      const stream = hasToken && !quoted && /^[0-9]+$/u.test(token) && op[0] !== "&" ? token : "";
      if (stream) { token = ""; hasToken = false; } else flushToken();
      redirect = `${redirect ? `${redirect} ` : ""}${stream}${op}`; target = true; i += op.length - 1; continue;
    }
    if (c === "\n" || c === ";" || c === "|" || c === "&") { flushCommand(); continue; }
    // Only these separate words in bash; a no-break space is part of a word.
    if (c === " " || c === "\t") { flushToken(); continue; }
    if (c === "*" || c === "?" || (c === "]" && bracket) || (c === "}" && brace >= 0 && brace !== i - 1)) later = true;
    if (c === "[") bracket = true;
    if (c === "{") brace = i;
    // ~/ is the home folder, which is known; ~name, ~+ and ~- are other places.
    if (c === "~" && (!hasToken || /^[A-Za-z_]\w*\+?=(?:.*:)?$/su.test(token)) && !/^(?:$|[\/\s;&|<>():])/u.test(src.slice(i + 1, i + 2))) later = true;
    add(c);
  }
  if (open) return { commands: [{ argv: [], text: src.trim(), allowable: false, why: "unbalanced quotes" }], parsed: false };
  flushCommand();
  if (depth < 4) for (const text of inner) commands.push(...parseCommandLine(text, depth + 1).commands.map((part) => ({ ...part, allowable: false, why: "command substitution" })));
  return { commands, parsed: true };
}

// `sed -n '1,40p' file` only prints. A sed counts as a read only when it is not in-place (-i)
// and every script is addresses (line numbers, $, /regex/) with print-only commands (p, =, l,
// q). Anything else -- s///, w (write a file), e (run a command), r, a script file -- is not.
function sedWrites(argv) {
  const args = argv.slice(1);
  if (args.some((a) => /^-[a-zA-Z]*i|^--in-place/u.test(a))) return true;
  const scripts = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-e" || args[i] === "--expression") scripts.push(args[i + 1] || "");
    else if (args[i] === "-f" || args[i] === "--file" || args[i].startsWith("--file=")) return true;
  }
  if (!scripts.length) scripts.push(args.find((a) => !a.startsWith("-")) || "");
  return !scripts.every((script) => /^[\d$,!+~\s;{}pq=lA]*$/u.test(script.replace(/\/(?:[^\\/]|\\.)*\//gu, "A")));
}

/** Words of the shell's own that stand before a command: the rules are for the command after them. */
const BEFORE_A_COMMAND = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{"]);

function describe(tokens, laters, files, notPlain) {
  let start = 0;
  while (start < tokens.length - 1 && BEFORE_A_COMMAND.has(tokens[start])) start += 1; // then cmd
  const words = start;
  while (start < tokens.length - 1 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[start])) start += 1; // FOO=1 cmd
  const argv = tokens.slice(start);
  const later = laters.filter((at) => at >= start).map((at) => at - start);
  const name = path.basename(argv[0] || "");
  let why = null;
  // `command -v X` / `-V` only says whether X exists; `command X` runs it.
  if (WRAPPERS.has(name) && argv.length > 1 && !(name === "command" && /^-[vV]$/u.test(argv[1]))) why = `runs another command (${name})`;
  else if (name === "sed" && sedWrites(argv)) why = "sed that edits files, writes or runs commands";
  else if (INTERPRETERS.test(name) && argv.slice(1).some((arg) => INLINE_CODE_FLAGS.has(arg))) why = `inline code (${name} ${argv.find((a) => INLINE_CODE_FLAGS.has(a))})`;
  // PAGER=... git log runs another program than the rule names.
  else if (start > words) why = "sets variables for the command";
  else why = notPlain;
  return { argv, text: argv.join(" "), allowable: !why, why, ...(later.length ? { later } : {}), ...(files.length ? { files } : {}), ...(start > words ? { setsVariables: true } : {}) };
}
