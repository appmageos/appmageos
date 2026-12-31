import { mailArgument, openMailConnection } from "../../accounts/MailConnection.js";

const ANSWER_MS = 60_000;
/** The largest single piece a server may send: a file of a mail in its base64 form. */
const MAX_LITERAL = 80 * 1024 * 1024;
const MAX_LINE = 4 * 1024 * 1024;

/** The server said no. `imapCode` is its reason in brackets, such as AUTHENTICATIONFAILED. */
const refusal = (command, line) => Object.assign(new Error(`IMAP ${command.split(" ").slice(0, command.startsWith("UID ") ? 2 : 1).join(" ")} was refused: ${line.replace(/^\S+ /u, "").slice(0, 200)}`), { code: "IMAP_REFUSED", imapCode: /^\S+ \S+ \[([A-Z-]+)/iu.exec(line)?.[1]?.toUpperCase() || null });
/** The connection ended or fell silent: nothing is known to be wrong with the account. */
const lost = (words) => Object.assign(new Error(words), { code: "ECONNRESET" });

/** An IMAP value: plain words in quotes; everything else as a literal, which can hold any byte. */
export const imapText = (value) => ({ text: String(value ?? "") });
/** A whole mail, sent as it is. */
export const imapBytes = (bytes) => ({ bytes });

/**
 * One signed-in connection to an IMAP server. It reads exact bytes: a mail's text can hold anything, also what looks like
 * the end of an answer. One command runs at a time.
 */
export class ImapSession {
  static async open({ host, port, ssl, user, password, ca, answerMs = ANSWER_MS }) {
    const { socket, greeted } = await openMailConnection({ protocol: "imap", host, port, ssl, ca });
    socket.setNoDelay?.(true);
    const session = new ImapSession(socket, answerMs);
    try {
      if (!greeted) {
        const { text } = await session._line();
        if (!/^\* (?:OK|PREAUTH)/iu.test(text)) throw refusal("greeting", text);
      }
      try { await session.command("LOGIN ", imapText(mailArgument(user)), " ", imapText(mailArgument(password))); } catch (error) {
        // Too many connections or a server in trouble is not a wrong password.
        if (error.code === "IMAP_REFUSED" && !/^(?:UNAVAILABLE|INUSE|LIMIT|SERVERBUG|CONTACTADMIN)$/u.test(error.imapCode || "")) throw Object.assign(new Error("The mail server refused the sign-in (401)"), { status: 401, cause: error });
        throw error;
      }
      const { lines } = await session.command("CAPABILITY");
      session.can = new Set(lines.flatMap((l) => /^\* CAPABILITY (.*)$/iu.exec(l.text)?.[1].toUpperCase().split(/\s+/u) || []));
      return session;
    } catch (error) { session.close(); throw error; }
  }

  constructor(socket, answerMs = ANSWER_MS) {
    Object.assign(this, { socket, answerMs, chunks: [], size: 0, ended: null, tag: 0, can: new Set(), selected: null });
    const wake = () => { this._wake?.(); };
    socket.on("data", (chunk) => { this.chunks.push(chunk); this.size += chunk.length; wake(); });
    socket.on("error", (error) => { this.ended ||= error; wake(); });
    socket.on("close", () => { this.ended ||= lost("The mail server closed the connection"); wake(); });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.ended && this.socket.writable) this.socket.end(`Z${this.tag} LOGOUT\r\n`);
    const timer = setTimeout(() => this.socket.destroy(), 1000);
    timer.unref?.();
  }

  async _more() {
    if (this.ended) throw this.ended;
    let timer;
    await new Promise((resolve, reject) => {
      this._wake = resolve;
      timer = setTimeout(() => reject(Object.assign(new Error("The mail server did not answer in time"), { code: "ETIMEDOUT" })), this.answerMs);
    }).finally(() => { clearTimeout(timer); this._wake = null; });
  }

  async _bytes(count) {
    while (this.size < count) await this._more();
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    this.size = all.length - count;
    this.chunks = this.size ? [all.subarray(count)] : [];
    return all.subarray(0, count);
  }

  /** One answer line: its text, with every literal in it replaced by a \u0000 and kept in `literals`. */
  async _line() {
    let text = "";
    const literals = [];
    for (;;) {
      let end, seen = 0;
      while ((end = this._lineEnd(seen)) < 0) {
        seen = this.size;
        if (seen > MAX_LINE) throw lost("The mail server's answer is too long");
        await this._more();
      }
      const piece = (await this._bytes(end + 1)).toString("latin1").replace(/\r?\n$/u, "");
      const literal = /~?\{(\d+)\+?\}$/u.exec(piece);
      if (!literal) return { text: text + piece.replaceAll("\u0000", ""), literals };
      const size = Number(literal[1]);
      if (size > MAX_LITERAL) throw Object.assign(new Error("The mail server sent more than Mail can read"), { code: "TOO_LARGE" });
      text += `${piece.slice(0, literal.index).replaceAll("\u0000", "")}\u0000`;
      literals.push(await this._bytes(size));
    }
  }

  _lineEnd(from) {
    let at = 0;
    for (const chunk of this.chunks) {
      if (at + chunk.length > from) { const i = chunk.indexOf(10, Math.max(0, from - at)); if (i >= 0) return at + i; }
      at += chunk.length;
    }
    return -1;
  }

  /** Sends one command, its parts plain text or imapText(). Resolves with every line of the answer; a NO or BAD is thrown. */
  command(...parts) {
    const run = (this._last || Promise.resolve()).then(() => this._command(parts));
    this._last = run.catch(() => {});
    return run;
  }

  /** Resolves when the bytes are on their way: the wait for an answer starts then. A mail with files takes a while on a slow line. */
  async _sent(bytes) {
    if (bytes.length < 65_536) { this.socket.write(bytes); return; }
    let timer;
    await new Promise((resolve, reject) => {
      this._wake = () => { if (this.ended) reject(this.ended); };
      timer = setTimeout(() => reject(Object.assign(new Error("The mail server took the mail too slowly"), { code: "ETIMEDOUT" })), this.answerMs + bytes.length / 5);
      this.socket.write(bytes, (error) => (error ? reject(error) : resolve()));
    }).finally(() => { clearTimeout(timer); this._wake = null; });
  }

  async _command(parts) {
    if (this.ended) throw this.ended;
    const tag = `A${this.tag += 1}`, lines = [];
    let out = `${tag} `;
    const answer = async (untilReady) => {
      for (;;) {
        const line = await this._line();
        if (untilReady && line.text.startsWith("+")) return null;
        if (line.text.startsWith(`${tag} `)) return line;
        if (/^\* BYE/iu.test(line.text)) this.ended ||= lost("The mail server ended the connection");
        lines.push(line);
      }
    };
    const check = (line) => { if (!/^\S+ OK\b/iu.test(line.text)) throw refusal(String(parts[0]), line.text); return { lines, text: line.text }; };
    for (const part of parts) {
      if (typeof part === "string") { out += part; continue; }
      if (!part.bytes && /^[\x20-\x7e]*$/u.test(part.text)) { out += `"${part.text.replace(/[\\"]/gu, "\\$&")}"`; continue; }
      const bytes = part.bytes || Buffer.from(part.text);
      this.socket.write(`${out}{${bytes.length}}\r\n`);
      const refused = await answer(true);
      if (refused) return check(refused);
      await this._sent(bytes);
      out = "";
    }
    this.socket.write(`${out}\r\n`);
    return check(await answer(false));
  }

  /** Opens a folder. The numbers tell whether anything in it changed; null where the server doesn't say. */
  async select(path) {
    this.selected = null;
    const { lines, text } = await this.command("SELECT ", imapText(path), this.can.has("CONDSTORE") || this.can.has("QRESYNC") ? " (CONDSTORE)" : "");
    const all = [...lines.map((l) => l.text), text].join("\n");
    const number = (pattern) => { const m = pattern.exec(all); return m ? m[1] : null; };
    this.selected = path;
    this.validity = Number(number(/\[UIDVALIDITY (\d+)\]/iu)) || 0; // of the open folder
    return { validity: this.validity, next: Number(number(/\[UIDNEXT (\d+)\]/iu)) || null, exists: Number(number(/^\* (\d+) EXISTS/imu)) || 0, modseq: number(/\[HIGHESTMODSEQ (\d+)\]/iu) };
  }

  /** UID FETCH as Map(uid -> { UID, FLAGS, … }), names in upper case. Literals are Buffers, lists are arrays. */
  async fetch(set, items) {
    const found = new Map();
    for (const line of (await this.command(`UID FETCH ${set} (${items})`)).lines) {
      const start = /^\* \d+ FETCH /iu.exec(line.text);
      if (!start) continue;
      const list = parseImap(line.text.slice(start[0].length), line.literals)[0];
      if (!Array.isArray(list)) continue;
      const item = {};
      for (let i = 0; i + 1 < list.length; i += 2) item[String(list[i]).toUpperCase()] = list[i + 1];
      // A server can send an unasked FLAGS line for the same mail in between.
      if (item.UID) found.set(Number(item.UID), { ...found.get(Number(item.UID)), ...item });
    }
    return found;
  }

  async search(...keys) {
    const { lines } = await this.command("UID SEARCH ", ...keys);
    return lines.flatMap((l) => /^\* SEARCH([\d ]*)/iu.exec(l.text)?.[1].trim().split(/\s+/u).filter(Boolean).map(Number) || []);
  }
}

/** An IMAP value list: atoms and quoted words as strings, NIL as null, (…) as arrays, \u0000 as the next literal. */
export function parseImap(text, literals = []) {
  let at = 0, literal = 0;
  const value = (depth) => {
    const c = text[at];
    if (c === "(") {
      at += 1;
      const list = [];
      while (at < text.length && text[at] !== ")") { if (text[at] === " ") { at += 1; continue; } list.push(depth > 60 ? skip() : value(depth + 1)); }
      at += 1;
      return list;
    }
    if (c === "\u0000") { at += 1; return literals[literal++] ?? null; }
    if (c === '"') {
      let word = "";
      for (at += 1; at < text.length && text[at] !== '"'; at += 1) { if (text[at] === "\\") at += 1; word += text[at] ?? ""; }
      at += 1;
      return Buffer.from(word, "latin1").toString("utf8");
    }
    return skip();
  };
  const skip = () => {
    const m = /^(?:\[[^\]]*\]|[^\s()\[\u0000"])+|^[\s\S]/u.exec(text.slice(at, at + 4096));
    at += m[0].length;
    return /^NIL$/iu.test(m[0]) ? null : m[0];
  };
  const out = [];
  while (at < text.length) { if (text[at] === " ") { at += 1; continue; } if (text[at] === ")") { at += 1; continue; } out.push(value(0)); }
  return out;
}

/** Numbers as an IMAP set, "1:3,7", cut into pieces a server accepts on one line. */
export function imapSets(numbers, limit = 900) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b), sets = [];
  let set = "";
  for (let i = 0; i < sorted.length;) {
    let end = i;
    while (sorted[end + 1] === sorted[end] + 1) end += 1;
    const range = end > i ? `${sorted[i]}:${sorted[end]}` : `${sorted[i]}`;
    if (set && set.length + range.length >= limit) { sets.push(set); set = ""; }
    set += `${set ? "," : ""}${range}`;
    i = end + 1;
  }
  return set ? [...sets, set] : sets;
}
