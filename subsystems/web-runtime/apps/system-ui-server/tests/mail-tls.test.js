// A mail password leaves the computer only over TLS with a verified certificate (AGENTS.md §4 "TLS always").
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ImapSmtpProvider from "../src/server/accounts/providers/ImapSmtpProvider.js";
import { accountServerUrl, ACCOUNT_PRIVACY_WORDS } from "../src/server/accounts/accountPrivacy.js";
import { CONNECTION_TEST_WORDS } from "../../settings/src/client/components/panels/helpers/accountHealth.js";

const SECRET = /LOGIN|AUTH|cGFzcw==|p"ass/u; // "pass" in base64
let dir, cert, key, open = [];

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "mail-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
    "-keyout", path.join(dir, "key"), "-out", path.join(dir, "cert")], { stdio: "ignore" });
  cert = readFileSync(path.join(dir, "cert"), "utf8"); key = readFileSync(path.join(dir, "key"), "utf8");
});
after(() => { for (const s of open) s.close(); rmSync(dir, { recursive: true, force: true }); });

const listen = server => new Promise(resolve => { open.push(server); server.listen(0, "127.0.0.1", () => resolve(server.address().port)); });

// A small mail server. `heard` is everything it received, `clear` what came before TLS.
async function mailServer(protocol, { implicit = false, starttls = true, sneak = "" } = {}) {
  const seen = { heard: "", clear: "" };
  const talk = (socket, secure, greet) => {
    let step = 0;
    socket.on("error", () => {});
    if (greet) socket.write(protocol === "imap" ? "* OK ready\r\n" : "220 ready\r\n");
    socket.on("data", chunk => {
      const text = chunk.toString(); seen.heard += text; if (!secure) seen.clear += text;
      if (/STARTTLS/u.test(text)) {
        if (!starttls) return socket.write(protocol === "imap" ? "S1 BAD no\r\n" : "502 no\r\n");
        socket.write((protocol === "imap" ? "S1 OK go\r\n" : "220 go\r\n") + sneak);
        socket.removeAllListeners("data");
        return talk(new tls.TLSSocket(socket, { isServer: true, cert, key }), true, false);
      }
      if (protocol === "imap") {
        const tag = text.split(" ")[0];
        return socket.write(/SEARCH/u.test(text) ? `* SEARCH\r\n${tag} OK\r\n` : `${tag} OK\r\n`);
      }
      const answers = secure || implicit ? ["250-hi\r\n250 AUTH LOGIN", "334 u", "334 p", "235 ok", "250 ok", "250 ok", "354 go", "250 sent", "221 bye"] : ["250-hi\r\n250 ok"];
      socket.write(`${answers[step++] ?? "250 ok"}\r\n`);
    });
  };
  const server = implicit ? tls.createServer({ cert, key }, s => talk(s, true, true)) : net.createServer(s => talk(s, false, true));
  if (implicit) server.on("tlsClientError", () => {});
  return { port: await listen(server), seen };
}

const creds = (port, extra = {}) => ({ email: "a@example.test", password: "pass", imapHost: "localhost", imapPort: port, smtpHost: "localhost", smtpPort: port, ...extra });
const draft = { to: ["b@example.test"], subject: "hi", bodyText: "hello" };

test("a server with a certificate nobody vouches for never gets the password", async () => {
  const provider = new ImapSmtpProvider();
  for (const [protocol, implicit] of [["imap", true], ["imap", false], ["smtp", false]]) {
    const { port, seen } = await mailServer(protocol, { implicit });
    const go = protocol === "imap" ? provider.fetchMessages(creds(port, { imapSsl: implicit })) : provider.sendMessage(creds(port), draft);
    await assert.rejects(go, { code: "certificate-not-trusted" }, `${protocol} ${implicit}`);
    assert.doesNotMatch(seen.heard, SECRET);
    if (protocol === "imap") await assert.rejects(provider.verifyConnection({}, creds(port, { imapSsl: implicit })), { code: "certificate-not-trusted" });
  }
});

test("a certificate for another name is refused", async () => {
  const { port, seen } = await mailServer("imap", { implicit: true });
  await assert.rejects(new ImapSmtpProvider({ ca: cert }).fetchMessages(creds(port, { imapHost: "127.0.0.1" })), { code: "certificate-not-trusted" });
  assert.doesNotMatch(seen.heard, SECRET);
});

test("a server without TLS never gets the password", async () => {
  const provider = new ImapSmtpProvider({ ca: cert });
  for (const protocol of ["imap", "smtp"]) {
    const { port, seen } = await mailServer(protocol, { starttls: false });
    const go = protocol === "imap" ? provider.fetchMessages(creds(port, { imapSsl: false })) : provider.sendMessage(creds(port, { smtpSsl: false }), draft);
    await assert.rejects(go, { code: "not-encrypted" });
    assert.doesNotMatch(seen.heard, SECRET);
  }
});

test("what was sent along with the STARTTLS answer is not taken as protected", async () => {
  const { port, seen } = await mailServer("smtp", { sneak: "250 injected\r\n" });
  await assert.rejects(new ImapSmtpProvider({ ca: cert }).sendMessage(creds(port), draft), { code: "not-encrypted" });
  assert.doesNotMatch(seen.heard, SECRET);
});

test("a trusted server works, with TLS from the start or after STARTTLS", async () => {
  const provider = new ImapSmtpProvider({ ca: cert });
  for (const implicit of [true, false]) {
    const { port, seen } = await mailServer("imap", { implicit });
    assert.deepEqual((await provider.fetchMessages(creds(port, { imapSsl: implicit }))).messages, []);
    assert.match(seen.heard, /LOGIN "a@example.test" "pass"/u);
    assert.doesNotMatch(seen.clear, SECRET);
  }
  const { port, seen } = await mailServer("smtp");
  assert.equal((await provider.sendMessage(creds(port), draft)).success, true);
  assert.match(seen.heard, /AUTH LOGIN[\s\S]*RCPT TO:<b@example.test>/u);
  assert.doesNotMatch(seen.clear, SECRET);
  await assert.rejects(provider.sendMessage(creds(port), { ...draft, to: ["b@example.test>\r\nDATA"] }), /line break/u);
});

test("a calendar or cloud server gets the password over https, or on the local network", () => {
  for (const ok of ["https://dav.example.com/x", "http://192.168.1.5:8080", "http://nas.local/dav", "http://nas", "http://[fe80::1]/"]) assert.ok(accountServerUrl(ok));
  for (const no of ["http://dav.example.com", "http://8.8.8.8", "ftp://nas.local"]) assert.throws(() => accountServerUrl(no), { code: "not-encrypted" });
});

test("each refusal has its sentence in the connection test", () => {
  for (const [code, words] of Object.entries(ACCOUNT_PRIVACY_WORDS)) assert.equal(CONNECTION_TEST_WORDS[code], words);
});
