// A CardDAV server on this computer for the tests, over real HTTP (RFC 6352, sync by RFC 6578), as strict as a strict one: an address
// book that may be written, a shared one that may only be read.
import { createHash } from "node:crypto";
import http from "node:http";

const USER = "me", PASSWORD = "made-up", HOME = "/dav/addressbooks/me/";
const NS = "xmlns:d=\"DAV:\" xmlns:card=\"urn:ietf:params:xml:ns:carddav\"";
const esc = (text) => String(text).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
const unfold = (text) => text.replace(/\r\n[ \t]/gu, "");
export const vcard = (...lines) => `${["BEGIN:VCARD", ...(lines.some((line) => line.startsWith("VERSION")) ? [] : ["VERSION:3.0"]), ...lines, "END:VCARD"].join("\r\n")}\r\n`;

export async function carddavServer({ lists = true, digest = false } = {}) {
  const cards = new Map(), changes = [], sockets = new Set();
  const dav = { own: `${HOME}contacts/`, shared: `${HOME}team/`, cards, requests: [], answer: null, oldest: 0, sharedMay: ["read"], login: USER, hidden: false };
  let version = 0;
  /** Somebody else puts a card (null: deletes it). */
  dav.put = (name, text) => {
    const href = name.startsWith("/") ? name : `${dav.own}${name}.vcf`;
    if (text === null) cards.delete(href); else cards.set(href, { text, etag: `"v${version += 1}"` });
    changes.push(href);
    return href;
  };
  dav.text = (name) => { const found = cards.get(name.startsWith("/") ? name : `${dav.own}${name}.vcf`); return found ? unfold(found.text) : null; };
  dav.find = (text) => [...cards.values()].map((card) => unfold(card.text)).find((card) => card.includes(text)) || null;

  const answer = (href, props) => `<d:response><d:href>${esc(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const gone = (href) => `<d:response><d:href>${esc(href)}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
  const multi = (...parts) => ({ status: 207, type: "application/xml", body: `<?xml version="1.0"?><d:multistatus ${NS}>${parts.join("")}</d:multistatus>` });
  const refused = (status, condition = "") => ({ status, type: "application/xml", body: `<?xml version="1.0"?><d:error ${NS}>${condition}</d:error>` });
  const book = (href, may) => answer(href, `<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:current-user-privilege-set>${may.map((name) => `<d:privilege><d:${name}/></d:privilege>`).join("")}</d:current-user-privilege-set>`);
  const tag = ([href, { etag }]) => answer(href, `<d:getetag>${esc(etag)}</d:getetag><d:resourcetype/>`);

  const wrong = (text) => {
    if (!text.endsWith("END:VCARD\r\n") || text.split("\r\n").some((line) => Buffer.byteLength(line) > 75 || /[\n\r]/u.test(line))) return "lines";
    const count = (name) => (unfold(text).match(new RegExp(`^(?:[\\w-]+\\.)?${name}[;:]`, "gmu")) || []).length;
    return count("UID") !== 1 || count("VERSION") !== 1 || count("FN") < 1 || (!text.includes("VERSION:4.0") && count("N") !== 1) ? "required properties" : null;
  };

  /** RFC 7616 with MD5; each question is good for three requests. */
  let asked = 0, uses = 0;
  const digestRight = ({ method, url, headers }) => {
    const sent = Object.fromEntries([...(headers.authorization || "").matchAll(/(\w+)="?([^",]+)"?/gu)].map((item) => [item[1], item[2]])), md5 = (...items) => createHash("md5").update(items.join(":")).digest("hex");
    return (uses += 1) <= 3 && sent.nonce === `n${asked}` && Number.parseInt(sent.nc, 16) === uses && sent.uri === url && sent.response === md5(md5(USER, "dav", PASSWORD), sent.nonce, sent.nc, sent.cnonce, "auth", md5(method, url));
  };

  const handle = ({ method, path, text, headers, url }) => {
    if (dav.stranger && !headers.authorization) return dav.stranger({ method, path, multi, book }); // what somebody who doesn't sign in gets
    if (digest && !digestRight({ method, url, headers })) { uses = 0; return { status: 401, headers: { "WWW-Authenticate": `Digest realm="dav", nonce="n${asked += 1}", qop="auth,auth-int", stale=${/^Digest/u.test(headers.authorization || "") && dav.credentials.password === PASSWORD}` } }; }
    if (!digest && headers.authorization !== `Basic ${Buffer.from(`${dav.login}:${PASSWORD}`).toString("base64")}`) return { status: 401, headers: { "WWW-Authenticate": "Basic realm=\"dav\"" } };
    if (method === "OPTIONS") return { status: 200, headers: { DAV: "1, 3, addressbook" } };
    if (path === "/.well-known/carddav") return { status: 301, headers: { Location: "/dav/" } };
    if (method === "PROPFIND" && path === "/dav/") return multi(answer(path, "<d:current-user-principal><d:href>/dav/principals/me/</d:href></d:current-user-principal>"));
    if (method === "PROPFIND" && path === "/dav/principals/me/") return multi(answer(path, `<card:addressbook-home-set><d:href>${HOME}</d:href></card:addressbook-home-set>`));
    if (method === "PROPFIND" && path === HOME) return multi(answer(HOME, "<d:resourcetype><d:collection/></d:resourcetype>"), book(dav.own, ["read", "write"]), dav.hidden ? "" : book(dav.shared, dav.sharedMay));
    if (path === dav.own || path === dav.shared) {
      const own = [...cards].filter(([href]) => href.startsWith(path));
      if (method === "PROPFIND") return multi(book(path, ["read"]), ...own.map(tag));
      if (text.includes("sync-collection")) {
        const token = /<d:sync-token>([^<]*)<\/d:sync-token>/u.exec(text)[1], from = token ? Number(token.split("/").at(-1)) : 0;
        if (!lists) return refused(415);
        if (token && from < dav.oldest) return refused(403, "<d:valid-sync-token/>");
        const hrefs = [...new Set(changes.slice(from))].filter((href) => href.startsWith(path) && (token || cards.has(href)));
        return multi(...hrefs.map((href) => (cards.has(href) ? tag([href, cards.get(href)]) : gone(href))), `<d:sync-token>http://example.test/sync/${changes.length}</d:sync-token>`);
      }
      if (text.includes("addressbook-multiget")) return multi(...[...text.matchAll(/<d:href>([^<]+)<\/d:href>/gu)].map(([, sent]) => {
        const href = decodeURIComponent(sent), found = cards.get(href);
        return found ? answer(href, `<d:getetag>${esc(found.etag)}</d:getetag><card:address-data>${esc(found.text)}</card:address-data>`) : gone(href);
      }));
      if (text.includes("addressbook-query")) { const uid = /<card:text-match[^>]*>([^<]+)</u.exec(text)[1]; return multi(...own.filter(([, card]) => unfold(card.text).includes(`\r\nUID:${uid}\r\n`)).map(tag)); }
    }
    const found = cards.get(path);
    if (method === "GET") return found ? { status: 200, type: "text/vcard", body: found.text, headers: { ETag: found.etag } } : { status: 404 };
    if (!path.startsWith(dav.own)) return { status: 403 };
    if ((headers["if-none-match"] === "*" && found) || (headers["if-match"] && (!found || !["*", found.etag].includes(headers["if-match"])))) return { status: 412 };
    if (method === "PUT") { const fault = wrong(text); if (fault) return refused(403, fault); dav.put(dav.renames && !found ? `${dav.own}n${version}.vcf` : path, text); return { status: found ? 204 : 201 }; }
    if (method === "DELETE") { if (!found) return { status: 404 }; dav.put(path, null); return { status: 204 }; }
    return { status: 405 };
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const asked = { method: req.method, url: req.url, path: decodeURIComponent(new URL(req.url, "http://localhost").pathname), headers: req.headers, text: Buffer.concat(chunks).toString() };
    dav.requests.push(asked);
    const planned = asked.headers.authorization || dav.toAnybody ? dav.answer?.(asked) : null; // without encryption each client asks first without a password
    const reply = planned?.status ? planned : handle(asked);
    if (planned === "lose") return req.socket.destroy(); // done, but the answer never arrives
    res.writeHead(reply.status, { ...(reply.type ? { "Content-Type": reply.type } : {}), ...reply.headers });
    return res.end(reply.body || "");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  dav.credentials = { serverUrl: `http://127.0.0.1:${port}`, username: USER, password: PASSWORD };
  dav.down = () => { for (const socket of sockets) socket.destroy(); return new Promise((resolve) => { server.close(resolve); }); };
  dav.back = () => new Promise((resolve) => { server.listen(port, "127.0.0.1", resolve); });
  dav.close = async () => { if (server.listening) await dav.down(); };
  return dav;
}
