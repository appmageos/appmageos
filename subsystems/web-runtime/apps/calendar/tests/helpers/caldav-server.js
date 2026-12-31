// A CalDAV server on this computer for the tests, over real HTTP: finding the calendars (RFC 5397, 6764), objects with versions (4791),
// lists of changes (6578) and who would be mailed about an invitation (6638). It checks what a strict server checks.
import http from "node:http";

const USER = "me", PASSWORD = "made-up", HOME = "/dav/calendars/me/", MAIL = "me@example.test";
const NS = "xmlns:d=\"DAV:\" xmlns:c=\"urn:ietf:params:xml:ns:caldav\" xmlns:x=\"http://apple.com/ns/ical/\"";
const esc = (text) => String(text).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
const unfold = (text) => text.replace(/\r\n[ \t]/gu, "");
/** An object of the calendar: lines, with the frame around them. */
export const ics = (...lines) => `${["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Another program//EN", ...lines.flat(), "END:VCALENDAR"].join("\r\n")}\r\n`;
export const vevent = (uid, ...lines) => ["BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20300101T000000Z", ...lines, "END:VEVENT"];

export async function caldavServer({ lists = true, scheduling = true } = {}) {
  const objects = new Map(), changes = [], sockets = new Set();
  const dav = { user: USER, password: PASSWORD, work: `${HOME}work/`, objects, requests: [], mails: [], answer: null, oldest: 0, page: Infinity };
  let version = 0;
  /** Somebody else puts an object (null: deletes it). */
  dav.put = (name, text) => {
    const href = name.startsWith("/") ? name : `${dav.work}${name}.ics`;
    if (text === null) objects.delete(href); else objects.set(href, { text, etag: `"v${version += 1}"` });
    changes.push(href);
    return objects.get(href)?.etag;
  };
  dav.text = (name) => { const found = objects.get(`${dav.work}${name}.ics`); return found ? unfold(found.text) : null; };
  dav.edit = (name, from, to) => { const text = dav.text(name); if (!text.includes(from)) throw new Error(`"${from}" is not in ${text}`); return dav.put(name, text.replace(from, to)); };

  const guests = (text) => [...(text || "").matchAll(/^ATTENDEE[^\r\n]*/gmu)].map(([line]) => line).filter((line) => !line.includes(MAIL) && !/SCHEDULE-AGENT=(?:NONE|CLIENT)/u.test(line));
  const mine = (text) => !/^ORGANIZER/mu.test(text) || new RegExp(`^ORGANIZER[^\\r\\n]*${MAIL}`, "mu").test(text);
  const answerIn = (text) => [...(text || "").matchAll(/^ATTENDEE[^\r\n]*/gmu)].map(([line]) => line).filter((line) => line.includes(MAIL)).join("|");
  const schedule = (before, after, headers) => {
    if (!scheduling) return;
    const text = after || before;
    if (mine(text)) { if (guests(before).length || guests(after).length) dav.mails.push(after ? "REQUEST" : "CANCEL"); }
    else if (after ? answerIn(before) !== answerIn(after) : headers["schedule-reply"] !== "F") dav.mails.push("REPLY");
  };

  const response = (href, props, missing = []) => `<d:response><d:href>${esc(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>${missing.length ? `<d:propstat><d:prop>${missing.map((name) => `<${name}/>`).join("")}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` : ""}</d:response>`;
  const multi = (...parts) => ({ status: 207, type: "application/xml; charset=utf-8", body: `<?xml version="1.0" encoding="UTF-8"?>\n<d:multistatus ${NS}>${parts.join("")}</d:multistatus>` });
  const refused = (status, condition = "") => ({ status, type: "application/xml", body: `<?xml version="1.0"?><d:error ${NS}>${condition}</d:error>` });
  const calendar = (href, name, kind, may) => response(href, `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>${esc(name)}</d:displayname><c:supported-calendar-component-set><c:comp name="${kind}"/></c:supported-calendar-component-set><x:calendar-color>#11AA33FF</x:calendar-color><d:current-user-privilege-set>${may.map((name) => `<d:privilege><d:${name}/></d:privilege>`).join("")}</d:current-user-privilege-set>`, ["c:calendar-description"]);

  /** What a strict server refuses to store. */
  const wrong = (text) => {
    const lines = text.split("\r\n");
    if (!text.endsWith("END:VCALENDAR\r\n") || lines.some((line) => Buffer.byteLength(line) > 75 || /[\n\r]/u.test(line))) return "lines";
    const whole = unfold(text), zones = [...whole.matchAll(/TZID="?([^:;"\r\n]+)"?[:;]/gu)].map((item) => item[1]);
    if (zones.some((zone) => !whole.includes(`\r\nTZID:${zone}\r\n`))) return "a zone without its VTIMEZONE";
    const events = whole.split("BEGIN:VEVENT").slice(1);
    if (!events.length || new Set(events.map((event) => /^UID:(.+)$/mu.exec(event)?.[1])).size !== 1) return "one UID";
    if (events.some((event) => !/^DTSTAMP:\d{8}T\d{6}Z$/mu.test(event) || (/^ATTENDEE/mu.test(event) && !/^ORGANIZER/mu.test(event)))) return "required properties";
    const days = events.map((event) => /^RECURRENCE-ID[^\r\n]*/mu.exec(event)?.[0] || "");
    return new Set(days).size !== days.length ? "a day twice" : null;
  };

  const handle = ({ method, path, text, headers }) => {
    if (headers.authorization !== `Basic ${Buffer.from(`${USER}:${dav.password}`).toString("base64")}`) return { status: 401, headers: { "WWW-Authenticate": "Basic realm=\"dav\"" } };
    if (method === "OPTIONS") return { status: 200, headers: { DAV: `1, 3, access-control, calendar-access${scheduling ? ", calendar-auto-schedule" : ""}` } };
    if (path === "/.well-known/caldav") return { status: 301, headers: { Location: "/dav/" } };
    if (method === "PROPFIND" && path === "/dav/") return multi(response(path, "<d:current-user-principal><d:href>/dav/principals/me/</d:href></d:current-user-principal>"));
    if (method === "PROPFIND" && path === "/dav/principals/me/") return multi(response(path, `<c:calendar-home-set><d:href>${HOME}</d:href></c:calendar-home-set><c:calendar-user-address-set><d:href>mailto:${MAIL}</d:href><d:href>/dav/principals/me/</d:href></c:calendar-user-address-set>`));
    if (method === "PROPFIND" && path === HOME && headers.depth === "1") return multi(response(HOME, "<d:resourcetype><d:collection/></d:resourcetype>"), calendar(dav.work, "Work & more", "VEVENT", ["read", "write"]), calendar(`${HOME}holidays/`, "Holidays", "VEVENT", ["read"]), calendar(`${HOME}tasks/`, "Tasks", "VTODO", ["all"]));
    if (path === dav.work || path === `${HOME}holidays/`) {
      const own = [...objects].filter(([href]) => href.startsWith(path)), tag = ([href, { etag }]) => response(href, `<d:getetag>${esc(etag)}</d:getetag><d:resourcetype/>`);
      if (method === "PROPFIND") return multi(response(path, "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>"), ...own.map(tag));
      if (text.includes("sync-collection")) {
        const token = /<d:sync-token>([^<]*)<\/d:sync-token>/u.exec(text)[1], from = token ? Number(token.split("/").at(-1)) : 0;
        if (!lists) return refused(415, "<d:supported-report/>");
        if (token && from < dav.oldest) return refused(403, "<d:valid-sync-token/>");
        const until = Math.min(changes.length, from + dav.page), hrefs = [...new Set(changes.slice(from, until))].filter((href) => href.startsWith(path) && (token || objects.has(href)));
        return multi(...hrefs.map((href) => (objects.has(href) ? tag([href, objects.get(href)]) : `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`)),
          until < changes.length ? `<d:response><d:href>${path}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>` : "", `<d:sync-token>http://example.test/sync/${until}</d:sync-token>`);
      }
      if (text.includes("calendar-multiget")) return multi(...[...text.matchAll(/<d:href>([^<]+)<\/d:href>/gu)].map(([, href]) => {
        const found = objects.get(href);
        return found ? response(href, `<d:getetag>${esc(found.etag)}</d:getetag><c:calendar-data>${esc(found.text)}</c:calendar-data>`) : `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
      }));
    }
    const found = objects.get(path);
    if (!path.startsWith(dav.work)) return { status: path.startsWith(HOME) ? 403 : 404 };
    if (method === "GET") return found ? { status: 200, type: "text/calendar", body: found.text, headers: { ETag: found.etag } } : { status: 404 };
    if (method === "PROPFIND") return found ? multi(response(path, `<d:getetag>${esc(found.etag)}</d:getetag>`)) : { status: 404 };
    if ((headers["if-none-match"] === "*" && found) || (headers["if-match"] && headers["if-match"] !== found?.etag)) return { status: 412 };
    if (method === "PUT") {
      const fault = wrong(text);
      if (fault) return refused(403, `<c:valid-calendar-data/>${fault}`);
      schedule(found?.text, unfold(text), headers);
      const etag = dav.put(path, text);
      return { status: found ? 204 : 201, headers: dav.silent ? {} : { ETag: etag } };
    }
    if (method === "DELETE") { if (!found) return { status: 404 }; schedule(unfold(found.text), null, headers); dav.put(path, null); return { status: 204 }; }
    return { status: 405 };
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const asked = { method: req.method, path: decodeURIComponent(new URL(req.url, "http://localhost").pathname), headers: req.headers, text: Buffer.concat(chunks).toString() };
    dav.requests.push(asked);
    const planned = asked.headers.authorization || dav.toAnybody ? dav.answer?.(asked) : null; // without encryption each client asks first without a password
    if (planned === "drop") return req.socket.destroy();
    const answer = planned?.status ? planned : handle(asked);
    if (planned === "lose") return req.socket.destroy();
    res.writeHead(answer.status, { ...(answer.type ? { "Content-Type": answer.type } : {}), ...answer.headers });
    return res.end(answer.body || "");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  dav.origin = `http://127.0.0.1:${port}`;
  dav.credentials = { serverUrl: dav.origin, username: USER, password: PASSWORD };
  const stop = () => { for (const socket of sockets) socket.destroy(); return new Promise((resolve) => { server.close(resolve); }); };
  dav.down = stop;
  dav.back = () => new Promise((resolve) => { server.listen(port, "127.0.0.1", resolve); });
  dav.close = async () => { if (server.listening) await stop(); };
  return dav;
}
