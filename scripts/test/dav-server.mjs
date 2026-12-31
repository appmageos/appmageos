// A CalDAV and CardDAV server for the live scripts, thrown away afterwards: Baïkal (sabre/dav) in a container
// on the machine under test, reachable from that machine only. It hands invitations from one of its accounts to
// another by itself and has no address to send mail from, so nothing ever leaves the machine.
// The accounts, their names and passwords are made up for one run.
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";

const exec = promisify(execFile);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Pinned: Baïkal 0.10.1 with nginx. */
export const IMAGE = "docker.io/ckulka/baikal@sha256:1a901125d121a3e414cda87c617bd322c57ae86b9d2aedbff7b3a7ac84bb23aa";
const HOME = "/dav.php";
const decode = (text) => text.replace(/&(lt|gt|quot|apos|amp|#13);/gu, (_all, name) => ({ lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&", "#13": "\r" }[name]));
/** Long lines of a card or an event are folded on the way; put together again. */
export const unfold = (text) => text.replace(/\r?\n[ \t]/gu, "");

/** Makes the settings, the store and the accounts, as Baïkal's own first-run pages do. The accounts come as base64 JSON. */
const SETUP = `<?php
$root = "/var/www/baikal"; $db = "$root/Specific/db/db.sqlite"; $users = json_decode(base64_decode("@USERS@"), true);
@mkdir("$root/Specific/db", 0770, true); @mkdir("$root/config", 0770, true);
$version = preg_match('/BAIKAL_VERSION\\W+([0-9.]+)/', file_get_contents("$root/Core/Distrib.php"), $m) ? $m[1] : "0.10.1";
file_put_contents("$root/config/baikal.yaml", "system:\\n    configured_version: '$version'\\n    timezone: UTC\\n    card_enabled: true\\n    cal_enabled: true\\n    invite_from: ''\\n    dav_auth_type: Basic\\n    admin_passwordhash: " . bin2hex(random_bytes(16)) . "\\n    failed_access_message: ''\\n    auth_realm: BaikalDAV\\n    base_uri: ''\\ndatabase:\\n    encryption_key: " . bin2hex(random_bytes(16)) . "\\n    backend: sqlite\\n    sqlite_file: $db\\n");
$pdo = new PDO("sqlite:$db"); $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$pdo->exec(file_get_contents("$root/Core/Resources/Db/SQLite/db.sql"));
$do = function ($sql, ...$values) use ($pdo) { $pdo->prepare($sql)->execute($values); return $pdo->lastInsertId(); };
foreach ($users as $user) {
  $who = "principals/" . $user["name"];
  $do("INSERT INTO users (username, digesta1) VALUES (?, ?)", $user["name"], md5($user["name"] . ":BaikalDAV:" . $user["password"]));
  $do("INSERT INTO principals (uri, email, displayname) VALUES (?, ?, ?)", $who, $user["email"], $user["name"]);
  $calendar = $do("INSERT INTO calendars (synctoken, components) VALUES (1, 'VEVENT,VTODO')");
  $do("INSERT INTO calendarinstances (calendarid, principaluri, access, displayname, uri, calendarorder) VALUES (?, ?, 1, ?, 'default', 0)", $calendar, $who, $user["calendar"]);
  $do("INSERT INTO addressbooks (principaluri, displayname, uri, synctoken) VALUES (?, 'Contacts', 'default', 1)", $who);
}
foreach (["$root/Specific", "$root/config"] as $folder) exec("chown -R nginx:nginx " . escapeshellarg($folder));
echo "ready";
`;

const NAME = "appmage-live-dav-", LABEL = "Test account ";
/** An online account that a run made here and could not remove, because it was killed. */
export const leftOver = (account) => account.providerId === "caldav-carddav" && String(account.label).startsWith(LABEL) && /^http:\/\/127\.0\.0\.1:\d+\/dav\.php\/$/u.test(account.config?.serverUrl || "");

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.on("error", reject);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

/** One folder of one account, as another program of that account sees it: read and written over HTTP, never through the system under test. */
class DavFolder {
  constructor(server, user, path, type, ending) { Object.assign(this, { server, user, path, type, ending }); }

  async ask(method, href, { body, headers = {}, allow = [] } = {}) {
    const answer = await new Promise((resolve, reject) => {
      const request = http.request({ host: "127.0.0.1", port: this.server.port, path: href, method, timeout: 20_000,
        headers: { Authorization: `Basic ${Buffer.from(`${this.user.name}:${this.user.password}`).toString("base64")}`, ...(body === undefined ? {} : { "Content-Length": Buffer.byteLength(body) }), ...headers } }, (reply) => {
        const parts = [];
        reply.on("data", (part) => parts.push(part));
        reply.on("end", () => resolve({ status: reply.statusCode, headers: reply.headers, text: Buffer.concat(parts).toString() }));
      });
      request.on("error", reject);
      request.on("timeout", () => request.destroy(new Error("The test server did not answer")));
      request.end(body);
    });
    if (answer.status >= 300 && !allow.includes(answer.status)) throw new Error(`The test server answered ${method} with ${answer.status}: ${answer.text.slice(0, 300)}`);
    return answer;
  }

  /** Everything in the folder: [{ href, etag, text }], the text with its long lines put together. */
  async all() {
    const { text } = await this.ask("PROPFIND", this.path, { headers: { Depth: "1", "Content-Type": "application/xml" }, body: '<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>' });
    const hrefs = [...text.matchAll(/<d:href>([^<]+)<\/d:href>/gu)].map(([, href]) => decode(href)).filter((href) => href.endsWith(this.ending));
    return (await Promise.all(hrefs.map((href) => this.read(href)))).filter(Boolean);
  }

  async read(href) {
    const { status, headers, text } = await this.ask("GET", href, { allow: [404] });
    return status === 404 ? null : { href, etag: headers.etag, text: unfold(text) };
  }

  /** The one entry that holds a text, or null; several are an error, because then something was doubled. */
  async find(text) {
    const found = (await this.all()).filter((item) => item.text.includes(text));
    if (found.length > 1) throw new Error(`The account has "${text}" ${found.length} times`);
    return found[0] || null;
  }

  async put(name, lines) {
    const href = `${this.path}${name}${this.ending}`;
    await this.ask("PUT", href, { headers: { "Content-Type": this.type }, body: `${lines.flat().join("\r\n")}\r\n` });
    return href;
  }

  /** Another program changes an entry: `from` becomes `to`, everything else stays. */
  async edit(href, from, to) {
    const now = await this.read(href);
    if (!now?.text.includes(from)) throw new Error(`The account has no "${from}" to change`);
    await this.ask("PUT", href, { headers: { "Content-Type": this.type, "If-Match": now.etag }, body: now.text.replace(from, to) });
  }

  remove(href) { return this.ask("DELETE", href); }
}

/**
 * @param {{ users: string[], engine?: string, run?: Function }} options users: names of the accounts to make
 * @returns the server: `users[name]` with `account` (for AccountRpc.addAccount), `email`, `cards` and `events`; `stop()`, `start()`, `close()`
 */
export async function startDavServer({ users, engine = "podman", run = exec }) {
  const call = (...args) => run(engine, args, { timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 });
  const container = `${NAME}${randomUUID().slice(0, 8)}`;
  // A run that was killed left its container. Only one script runs on a machine at a time.
  const old = (await call("ps", "--all", "--filter", `name=^${NAME}`, "--format", "{{.Names}}")).stdout.split(/\s+/u).filter((name) => name.startsWith(NAME));
  if (old.length) await call("rm", "--force", "--volumes", ...old);
  const had = await call("image", "inspect", IMAGE).then(() => true, () => false);
  const server = { port: await freePort(), users: {} };
  const people = users.map((name) => ({ name, password: randomBytes(12).toString("hex"), email: `${name}@example.test`, calendar: `Calendar of ${name}` }));
  const answers = async () => {
    const end = Date.now() + 60_000;
    for (;;) {
      try { await server.users[users[0]].cards.all(); return; } catch (error) { if (Date.now() > end) throw new Error(`The test server did not start: ${error.message}`); }
      await pause(300);
    }
  };
  /** The container goes, with everything in it; the image too, unless it was there before. */
  server.close = async () => {
    await call("rm", "--force", "--volumes", container).catch((error) => { if (!/no such container/iu.test(String(error.stderr))) throw error; });
    if (!had) await call("rmi", IMAGE);
  };
  server.stop = () => call("stop", "--time", "2", container);
  server.start = async () => { await call("start", container); await answers(); };
  for (const user of people) {
    const folder = (kind, type, ending) => new DavFolder(server, user, `${HOME}/${kind}/${user.name}/default/`, type, ending);
    server.users[user.name] = { ...user, cards: folder("addressbooks", "text/vcard; charset=utf-8", ".vcf"), events: folder("calendars", "text/calendar; charset=utf-8", ".ics") };
    const serverUrl = `http://127.0.0.1:${server.port}${HOME}/`; // as Baïkal tells its people; its own redirect to it forgets the port
    server.users[user.name].account = { providerId: "caldav-carddav", label: `${LABEL}${user.name}`, username: user.name, credentials: { serverUrl, username: user.name, password: user.password }, config: { serverUrl } };
  }
  try {
    await call("run", "--detach", "--name", container, "--publish", `127.0.0.1:${server.port}:80`, IMAGE);
    const setup = SETUP.replace("@USERS@", Buffer.from(JSON.stringify(people)).toString("base64"));
    const { stdout } = await call("exec", container, "php", "-r", setup.replace(/^<\?php\n/u, ""));
    if (!stdout.endsWith("ready")) throw new Error(`The test server could not be set up: ${stdout.slice(0, 300)}`);
    await answers();
    return server;
  } catch (error) {
    await server.close().catch(() => {});
    throw error;
  }
}
