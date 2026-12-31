// A mail server on this computer for tests: STARTTLS with its own certificate, then the usual dialogue. `taken` holds the
// mails it accepted; `plan` says what it does with the next ones. Nothing ever leaves the computer.
import net from "node:net";
import tls from "node:tls";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";

export async function fakeSmtp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fake-smtp-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", path.join(dir, "key"), "-out", path.join(dir, "cert")], { stdio: "ignore" });
  const cert = readFileSync(path.join(dir, "cert"), "utf8"), key = readFileSync(path.join(dir, "key"), "utf8");
  const sockets = new Set();
  const smtp = { taken: [], connections: 0, plan: {}, ca: cert };
  const talk = (socket, secure) => {
    let pending = "", data = null, login = 0;
    const mail = { from: null, to: [] };
    const answer = (text) => socket.writable && socket.write(`${text}\r\n`);
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const line = async (text) => {
      const { plan } = smtp;
      if (data !== null) {
        if (text !== ".") { data.push(text.startsWith("..") ? text.slice(1) : text); return; }
        const raw = data.join("\r\n"); data = null;
        if (plan.dropBeforeTaking) return socket.destroy();
        if (plan.holdMessage) await plan.holdMessage;
        if (plan.message) return answer(plan.message);
        smtp.taken.push({ ...mail, raw });
        if (plan.dropAfterTaking) return socket.destroy();
        return answer("250-taken\r\n250 as 1");
      }
      if (login) { login -= 1; return answer(login ? "334 UGFzc3dvcmQ6" : plan.login || "235 ok"); }
      if (/^EHLO/u.test(text)) return answer(secure ? "250-hi\r\n250-SIZE 1000000\r\n250 AUTH LOGIN" : "250-hi\r\n250 STARTTLS");
      if (/^STARTTLS/u.test(text)) { answer("220 go"); socket.removeAllListeners("data"); return talk(new tls.TLSSocket(socket, { isServer: true, cert, key }), true); }
      if (/^AUTH LOGIN/u.test(text)) { login = 2; return answer("334 VXNlcm5hbWU6"); }
      if (/^MAIL FROM/u.test(text)) { mail.from = /<(.*)>/u.exec(text)[1]; return answer(plan.sender || "250 ok"); }
      if (/^RCPT TO/u.test(text)) { const to = /<(.*)>/u.exec(text)[1]; if (plan.refuse === to) return answer("550 5.1.1 no such person"); mail.to.push(to); return answer("250 ok"); }
      if (/^DATA/u.test(text)) { data = []; return answer("354 go"); }
      if (/^QUIT/u.test(text)) return plan.silentQuit ? null : answer("221 bye");
      return answer("250 ok");
    };
    let queue = Promise.resolve();
    socket.on("data", (chunk) => {
      pending += chunk.toString();
      for (let end; (end = pending.indexOf("\r\n")) >= 0;) { const text = pending.slice(0, end); pending = pending.slice(end + 2); if (/^STARTTLS/u.test(text)) { void line(text); return; } queue = queue.then(() => line(text)); }
    });
    if (!secure) answer("220 ready");
  };
  const server = net.createServer((socket) => { smtp.connections += 1; talk(socket, false); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  smtp.port = server.address().port;
  smtp.close = async () => { for (const s of sockets) s.destroy(); await new Promise((resolve) => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); };
  return smtp;
}
