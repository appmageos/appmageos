// An IMAP server on this computer for tests: TLS with its own certificate, folders in memory, the commands a mail program needs.
// It works on the raw mails (their structure is read from them), so what a test puts in is what a real server would hand over.
import tls from "node:tls";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";

/** A raw mail as { headers, body, parts } with its MIME parts. */
function mime(raw) {
  const at = raw.indexOf("\r\n\r\n"), head = raw.slice(0, at), body = raw.slice(at + 4);
  const headers = {};
  for (const line of head.replace(/\r\n[ \t]+/gu, " ").split("\r\n")) { const i = line.indexOf(":"); headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
  const [type, ...rest] = (headers["content-type"] || "text/plain").split(";");
  const parameters = {};
  for (const m of rest.join(";").matchAll(/([\w*]+)=(?:"([^"]*)"|([^;\s]+))/gu)) parameters[m[1].toLowerCase()] = m[2] ?? m[3];
  const node = { head, headers, body, type: type.trim().toLowerCase(), parameters, parts: [] };
  if (node.type.startsWith("multipart/")) node.parts = `\r\n${body}`.split(`\r\n--${parameters.boundary}`).slice(1).filter((p) => !p.startsWith("--")).map((p) => mime(p.replace(/^\r\n/u, "")));
  return node;
}
const quote = (text) => (text === undefined || text === null || text === "" ? "NIL" : `"${String(text).replace(/[\\"]/gu, "\\$&")}"`);
const list = (parameters) => { const all = Object.entries(parameters); return all.length ? `(${all.map(([k, v]) => `${quote(k)} ${quote(v)}`).join(" ")})` : "NIL"; };
function structure(node) {
  const [type, sub] = node.type.split("/");
  if (node.parts.length) return `(${node.parts.map(structure).join("")} ${quote(sub)} ${list(node.parameters)} NIL NIL NIL)`;
  let disposition = "NIL";
  if (node.headers["content-disposition"]) {
    const [kind, ...rest] = node.headers["content-disposition"].split(";"), parameters = {};
    for (const m of rest.join(";").matchAll(/([\w*]+)=(?:"([^"]*)"|([^;\s]+))/gu)) parameters[m[1]] = m[2] ?? m[3];
    disposition = `(${quote(kind.trim())} ${list(parameters)})`;
  }
  return `(${quote(type)} ${quote(sub)} ${list(node.parameters)} ${quote(node.headers["content-id"])} NIL ${quote(node.headers["content-transfer-encoding"] || "7bit")} ${Buffer.byteLength(node.body, "latin1")}${type === "text" ? ` ${node.body.split("\r\n").length}` : ""} NIL ${disposition} NIL NIL)`;
}
const part = (node, path) => path.split(".").reduce((n, i) => (n.parts.length ? n.parts[i - 1] : n), node);
const inSet = (set, uid, max) => set.split(",").some((r) => { const [a, b = a] = r.split(":").map((v) => (v === "*" ? max : Number(v))); return uid >= Math.min(a, b) && uid <= Math.max(a, b); });

export async function fakeImap({ capabilities = "IMAP4rev1 SPECIAL-USE MOVE UIDPLUS CONDSTORE", folders = { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash" }, separator = "/", namespace = '(("" "/")) NIL NIL' } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fake-imap-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", path.join(dir, "key"), "-out", path.join(dir, "cert")], { stdio: "ignore" });
  const cert = readFileSync(path.join(dir, "cert"), "utf8"), key = readFileSync(path.join(dir, "key"), "utf8");
  const sockets = new Set();
  const imap = { ca: cert, folders: new Map(), commands: [], logins: 0, plan: {}, password: "pass" };
  const make = (name, use = "") => imap.folders.set(name, { name, use, validity: 7, next: 1, modseq: 1, mails: [] });
  for (const [name, use] of Object.entries(folders)) make(name, use);
  imap.make = make;
  /** Another program renamed a folder. */
  imap.rename = (from, to) => { const f = imap.folders.get(from); imap.folders.delete(from); f.name = to; imap.folders.set(to, f); };
  const touch = (folder) => { folder.modseq += 1; };
  /** Puts a raw mail into a folder; "\n" ends lines. Returns its number. */
  imap.put = (name, raw, { flags = [], date = "17-Dec-2026 10:00:00 +0000" } = {}) => {
    const folder = imap.folders.get(name), uid = folder.next++;
    folder.mails.push({ uid, flags: new Set(flags), raw: Buffer.isBuffer(raw) ? raw.toString("latin1") : Buffer.from(raw.replace(/\r?\n/gu, "\r\n")).toString("latin1"), date });
    touch(folder);
    return uid;
  };
  imap.find = (name, uid) => imap.folders.get(name).mails.find((m) => m.uid === uid);
  imap.flag = (name, uid, flag, on = true) => { const m = imap.find(name, uid); if (on) m.flags.add(flag); else m.flags.delete(flag); touch(imap.folders.get(name)); };
  imap.remove = (name, uid) => { const f = imap.folders.get(name); f.mails = f.mails.filter((m) => m.uid !== uid); touch(f); };
  imap.move = (from, uid, to) => { const m = imap.find(from, uid); imap.remove(from, uid); const f = imap.folders.get(to), next = f.next++; f.mails.push({ ...m, uid: next }); touch(f); return next; };
  /** The server was set up afresh: other numbers for the same mails. */
  imap.renumber = (name) => { const f = imap.folders.get(name); f.validity += 1; f.mails.forEach((m, i) => { m.uid = i + 1; }); f.next = f.mails.length + 1; touch(f); };

  const answer = (socket, tag, line, literals) => {
    let folder = socket.folder;
    const say = (text) => socket.writable && socket.write(Buffer.from(`${text}\r\n`, "latin1"));
    const args = [];
    let rest = line, literal = 0;
    for (let m; (m = /^\s*(?:"((?:[^"\\]|\\.)*)"|\u0001|([^\s"\u0001]+))/u.exec(rest)); rest = rest.slice(m[0].length)) args.push(m[1] !== undefined ? m[1].replace(/\\(.)/gu, "$1") : m[2] ?? literals[literal++]);
    let [name, ...a] = args;
    name = name.toUpperCase();
    if (name === "UID") name = `UID ${a.shift().toUpperCase()}`;
    imap.commands.push(line.startsWith("LOGIN") ? "LOGIN" : line);
    const { plan } = imap;
    if (plan.refuse?.[name]) return say(`${tag} NO ${plan.refuse[name]}`);
    if (plan.dropOn === name) { plan.dropOn = null; return socket.destroy(); }
    // Done, and then the connection breaks before the answer.
    if (plan.dropAfter === name) { plan.dropAfter = null; const write = socket.write; socket.write = () => true; setImmediate(() => { socket.write = write; socket.destroy(); }); }
    const ok = (extra = "") => say(`${tag} OK ${extra}done`);
    const picked = (set) => folder.mails.filter((m) => inSet(set, m.uid, folder.mails.at(-1)?.uid || 0));
    const transfer = (set, keep) => {
      const to = imap.folders.get(a[1]);
      if (!to) return say(`${tag} NO [TRYCREATE] no such folder`);
      const mails = picked(set), uids = mails.map((m) => { const uid = to.next++; to.mails.push({ ...m, uid, flags: new Set(m.flags) }); return uid; });
      touch(to);
      if (!keep) { folder.mails = folder.mails.filter((m) => !mails.includes(m)); touch(folder); }
      const code = capabilities.includes("UIDPLUS") && mails.length ? `[COPYUID ${to.validity} ${mails.map((m) => m.uid).join(",")} ${uids.join(",")}] ` : "";
      if (!keep && code) { say(`* OK ${code}moved`); return ok(); }
      return ok(code);
    };
    switch (name) {
      case "LOGIN": imap.logins += 1; return a[1] === imap.password ? ok() : say(`${tag} NO [AUTHENTICATIONFAILED] wrong`);
      case "CAPABILITY": say(`* CAPABILITY ${capabilities}`); return ok();
      case "LIST": for (const f of imap.folders.values()) {
        say(`* LIST (\\HasNoChildren${f.use ? ` ${f.use}` : ""}) "${separator}" ${quote(f.name)}`);
        if (/STATUS/u.test(line) && !f.use.includes("\\Noselect")) say(`* STATUS ${quote(f.name)} (MESSAGES ${f.mails.length} UIDNEXT ${f.next} UIDVALIDITY ${f.validity}${/HIGHESTMODSEQ/u.test(line) ? ` HIGHESTMODSEQ ${f.modseq}` : ""})`);
      } return ok();
      case "NAMESPACE": say(`* NAMESPACE ${namespace}`); return ok();
      case "CREATE": if (imap.folders.has(a[0])) return say(`${tag} NO [ALREADYEXISTS] there is one`); make(a[0]); return ok();
      case "SUBSCRIBE": case "UNSUBSCRIBE": return ok();
      case "DELETE": imap.folders.delete(a[0]); return ok();
      case "APPEND": {
        const to = imap.folders.get(a[0]);
        if (!to) return say(`${tag} NO [TRYCREATE] no such folder`);
        const uid = imap.put(a[0], Buffer.from(literals.at(-1)), { flags: a.slice(1, -1).join(" ").replace(/[()]/gu, "").split(" ").filter((f) => f.startsWith("\\")), date: a.find((x, i) => i > 0 && /^\d{2}-\w{3}-\d{4} \d{2}:/u.test(String(x))) });
        if (plan.dropAfterAppend) { plan.dropAfterAppend = false; return socket.destroy(); }
        return ok(capabilities.includes("UIDPLUS") ? `[APPENDUID ${to.validity} ${uid}] ` : "");
      }
      case "EXPUNGE": folder.mails = folder.mails.filter((m) => !m.flags.has("\\Deleted")); touch(folder); return ok();
      case "SELECT": {
        folder = socket.folder = imap.folders.get(a[0]);
        if (!folder || plan.closed === folder.name) return say(`${tag} NO no such folder, or no permission`);
        say(`* ${folder.mails.length} EXISTS`); say(`* OK [UIDVALIDITY ${folder.validity}] ok`); say(`* OK [UIDNEXT ${folder.next}] ok`);
        if (capabilities.includes("CONDSTORE")) say(`* OK [HIGHESTMODSEQ ${folder.modseq}] ok`);
        return ok("[READ-WRITE] ");
      }
      case "UID SEARCH": {
        let found = folder.mails;
        const q = a.join("\u0002");
        const range = /UID\u0002(\d+:\d+)/u.exec(q);
        if (range) found = picked(range[1]);
        for (const [, not, field, word] of q.matchAll(/(NOT\u0002)?(TEXT|FROM|SUBJECT|TO|CC|HEADER\u0002[Cc][Oo][Nn][Tt][Ee][Nn][Tt]-[Tt][Yy][Pp][Ee])\u0002([^\u0002]+)/gu)) found = found.filter((m) => {
          const text = field === "TEXT" ? Buffer.from(m.raw, "latin1").toString() : new RegExp(`^${field.replace("HEADER\u0002", "")}:.*$`, "imu").exec(m.raw)?.[0] || "";
          return text.toLowerCase().includes(word.toLowerCase()) !== Boolean(not);
        });
        const [, wanted] = /HEADER\u0002MESSAGE-ID\u0002([^\u0002]+)/u.exec(q) || [];
        if (wanted) found = found.filter((m) => (/^message-id:(.*)$/imu.exec(m.raw)?.[1] || "").includes(wanted));
        const [, larger] = /LARGER\u0002(\d+)/u.exec(q) || [];
        if (larger) found = found.filter((m) => m.raw.length > Number(larger));
        if (/UNSEEN/u.test(q)) found = found.filter((m) => !m.flags.has("\\Seen"));
        say(`* SEARCH ${found.filter((m) => !m.flags.has("\\Deleted")).map((m) => m.uid).join(" ")}`);
        return ok();
      }
      case "UID STORE": {
        if (plan.readOnly === folder.name) return say(`${tag} NO this folder can only be read`);
        const [set, sign, ...flags] = a, names = flags.join(" ").replace(/[()]/gu, "").split(" ");
        for (const m of picked(set)) for (const f of names) if (sign.startsWith("+")) m.flags.add(f); else m.flags.delete(f);
        touch(folder);
        return ok();
      }
      case "UID MOVE": return transfer(a[0], false);
      case "UID COPY": return transfer(a[0], true);
      case "UID EXPUNGE": folder.mails = folder.mails.filter((m) => !(picked(a[0]).includes(m) && m.flags.has("\\Deleted"))); touch(folder); return ok();
      case "UID FETCH": {
        if (plan.broken && /BODY/u.test(line) && picked(a[0]).some((m) => m.uid === plan.broken)) return say(`${tag} NO [CORRUPTION] can not read a mail`);
        const items = line.slice(line.indexOf("(") + 1, -1);
        const mails = picked(a[0]);
        if (plan.dropDuringFetch !== undefined && /BODYSTRUCTURE/u.test(items) && plan.dropDuringFetch-- <= 0) { delete plan.dropDuringFetch; return socket.destroy(); }
        mails.forEach((m, i) => {
          const node = mime(m.raw), out = [`UID ${m.uid}`];
          const bytes = (label, text) => out.push(`${label} {${Buffer.byteLength(text, "latin1")}}\r\n${text}`);
          if (/\bFLAGS/u.test(items)) out.push(`FLAGS (${[...m.flags].join(" ")})`);
          if (/INTERNALDATE/u.test(items)) out.push(`INTERNALDATE "${m.date}"`);
          if (/RFC822\.SIZE/u.test(items)) out.push(`RFC822.SIZE ${m.raw.length}`);
          if (/BODYSTRUCTURE/u.test(items)) out.push(`BODYSTRUCTURE ${structure(node)}`);
          if (/BODY\.PEEK\[HEADER\]/u.test(items)) bytes("BODY[HEADER]", `${node.head}\r\n\r\n`);
          if (/HEADER\.FIELDS/u.test(items)) bytes("BODY[HEADER.FIELDS (MESSAGE-ID)]", `${/^message-id:.*$/imu.exec(node.head)?.[0] || ""}\r\n\r\n`);
          if (/BODY\.PEEK\[\]/u.test(items)) bytes("BODY[]", m.raw);
          for (const [, p] of items.matchAll(/BODY\.PEEK\[([\d.]+)\]/gu)) bytes(`BODY[${p}]`, part(node, p).body);
          say(`* ${folder.mails.indexOf(m) + 1} FETCH (${out.join(" ")})`);
        });
        return ok();
      }
      case "LOGOUT": say("* BYE bye"); ok(); return socket.end();
      default: return say(`${tag} BAD ${name}`);
    }
  };

  const server = tls.createServer({ cert, key }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let pending = "", line = "", literals = [], need = 0;
    socket.setNoDelay(true);
    socket.write("* OK ready\r\n");
    let queue = Promise.resolve();
    socket.on("data", (chunk) => {
      pending += chunk.toString("latin1");
      for (;;) {
        if (need) { if (pending.length < need) return; literals.push(Buffer.from(pending.slice(0, need), "latin1").toString()); pending = pending.slice(need); need = 0; line += "\u0001"; continue; }
        const end = pending.indexOf("\r\n");
        if (end < 0) return;
        const text = pending.slice(0, end); pending = pending.slice(end + 2);
        const literal = /\{(\d+)\}$/u.exec(text);
        if (literal) { line += text.slice(0, literal.index); need = Number(literal[1]); socket.write("+ go\r\n"); continue; }
        const whole = line + text, given = literals, [tag] = whole.split(" ");
        line = ""; literals = [];
        queue = queue.then(async () => { if (imap.plan.hold) await imap.plan.hold; answer(socket, tag, whole.slice(tag.length + 1), given); });
      }
    });
  });
  server.on("tlsClientError", () => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  imap.port = server.address().port;
  /** Nothing answers any more (a cut connection) until back(). */
  imap.down = async () => { for (const s of sockets) s.destroy(); await new Promise((resolve) => server.close(resolve)); };
  imap.back = () => new Promise((resolve) => server.listen(imap.port, "127.0.0.1", resolve));
  imap.close = async () => { for (const s of sockets) s.destroy(); if (server.listening) await new Promise((resolve) => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); };
  return imap;
}

/** A simple raw mail. */
export const rawMail = ({ id, from = "Ada <ada@example.test>", to = "me@example.test", subject = "Hello", text = "Hello there", headers = "" }) =>
  `Message-ID: <${id}@example.test>\nFrom: ${from}\nTo: ${to}\nSubject: ${subject}\n${headers ? `${headers}\n` : ""}Content-Type: text/plain; charset=utf-8\n\n${text}`;
