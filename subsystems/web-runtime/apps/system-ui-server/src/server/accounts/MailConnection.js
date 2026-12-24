import { readFile } from "node:fs/promises";
import net from "node:net";
import tls from "node:tls";
import { privacyError } from "./accountPrivacy.js";

// The only way mail reaches a server: TLS with a verified certificate, before anything of the
// account is sent. Ports 993 and 465 (and an IMAP port the person marked SSL) start with TLS; the
// rest start plain and must upgrade with STARTTLS. There is no switch to go on without it.


// The computer's trust store, where a person adds their own mail server's authority. The runtime's
// built-in list is used where the file is missing.
const SYSTEM_CA = "/etc/ssl/certs/ca-certificates.crt";
const authorities = async extra => {
  const all = [await readFile(SYSTEM_CA, "utf8").catch(() => null), extra].filter(Boolean);
  return all.length ? { ca: all } : {};
};

const CERTIFICATE = /^(?:CERT_|ERR_TLS_CERT|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_SSL_)|certificate/iu;

const startsWithTls = (protocol, port, ssl) => protocol === "smtp" ? port === 465 : port === 993 || (ssl !== false && port !== 143);

/** Send a line (or nothing, for the greeting) on the plain socket and wait for the whole answer. */
function ask(socket, line, complete) {
  return new Promise((resolve, reject) => {
    let text = "";
    const read = chunk => {
      text += chunk.toString("latin1");
      if (text.length > 65536) return reject(new Error("Mail server answer is too long"));
      if (complete.test(text)) { socket.off("data", read); resolve(text); }
    };
    socket.on("data", read);
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("The mail server closed the connection")));
    if (line) socket.write(`${line}\r\n`);
  });
}

const SMTP_END = /^\d{3} [^\n]*\n$/mu;

async function startTls(socket, protocol) {
  if (protocol === "imap") {
    await ask(socket, null, /^\* [^\n]*\n/u);
    const said = await ask(socket, "S1 STARTTLS", /^S1 [^\n]*\n/mu);
    // Exactly the answer: bytes sent along with it came before TLS and count as tampering.
    if (!/^(?:\* [^\n]*\n)*S1 OK[^\n]*\n$/iu.test(said)) throw privacyError("not-encrypted");
    return;
  }
  await ask(socket, null, SMTP_END);
  await ask(socket, "EHLO appmage.local", SMTP_END);
  if (!/^220 [^\n]*\n$/u.test(await ask(socket, "STARTTLS", SMTP_END))) throw privacyError("not-encrypted");
}

function secure(options, host) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ ...options, host, ...(net.isIP(host) ? {} : { servername: host }), rejectUnauthorized: true }, () => {
      const wrong = socket.authorized ? tls.checkServerIdentity(host, socket.getPeerCertificate()) : socket.authorizationError || new Error("unauthorized");
      if (wrong) { socket.destroy(); reject(privacyError("certificate-not-trusted", wrong)); } else resolve(socket);
    });
    socket.once("error", error => reject(CERTIFICATE.test(`${error.code || ""}`) || CERTIFICATE.test(error.message) ? privacyError("certificate-not-trusted", error) : error));
  });
}

/**
 * A verified TLS socket to a mail server. After STARTTLS the server has already greeted
 * (`greeted`), so the caller speaks first; otherwise the greeting is still to come.
 * `ca` adds an authority for this connection (tests).
 */
export async function openMailConnection({ protocol, host, port, ssl, timeoutMs = 12000, ca } = {}) {
  const trust = await authorities(ca);
  let plain = null, socket = null, timer = null;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`Mail connection timed out (${host}:${port})`), { code: "ETIMEDOUT" })), timeoutMs); });
  const open = async () => {
    if (startsWithTls(protocol, port, ssl)) { socket = await secure({ port, ...trust }, host); return { socket, greeted: false }; }
    plain = net.connect({ host, port });
    plain.on("error", () => {}); // each step has its own handler; none may be unhandled between them
    await startTls(plain, protocol);
    socket = await secure({ socket: plain, ...trust }, host);
    return { socket, greeted: true };
  };
  try { return await Promise.race([open(), deadline]); }
  catch (error) { plain?.destroy(); socket?.destroy(); throw error; }
  finally { clearTimeout(timer); }
}

/** A value inside a mail command: a line break in it would be a second command. */
export function mailArgument(value) {
  const text = String(value ?? "");
  if (/[\r\n\0]/u.test(text)) throw new Error("Mail command value contains a line break");
  return text;
}
