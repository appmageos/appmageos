// A mailbox at Microsoft for tests, on top of fake-microsoft.js: Graph's mail over real HTTP. Nothing leaves the computer.
// It holds Mail to Graph's rules: a mail keeps its id only for who asks for immutable ids, a mark belongs to one folder, a page has
// at most `pageSize` mails, a filter and an order that don't fit together are refused, a message above 4 MB is refused.
import { fakeMicrosoft } from "./fake-microsoft.js";
import MicrosoftProvider from "../../src/server/accounts/providers/MicrosoftProvider.js";

const KNOWN = { inbox: "Inbox", sentitems: "Sent Items", drafts: "Drafts", deleteditems: "Deleted Items", junkemail: "Junk Email", outbox: "Outbox", archive: "Archive" };
const seconds = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
const person = (text) => { const m = /^(.*?)\s*<(.+)>$/u.exec(text); return { emailAddress: m ? { name: m[1].replace(/^"|"$/gu, ""), address: m[2] } : { name: text, address: text } }; };
const refused = (status, code, message = code) => ({ status, json: { error: { code, message } } });

export async function fakeOutlook({ pageSize = 1000, noArchive = false } = {}) {
  const ms = await fakeMicrosoft();
  const box = Object.assign(ms, { mails: new Map(), folders: new Map(), files: new Map(), log: [], marksFrom: 0, uploads: new Map(), sent: [], full: false });
  let count = 0;
  for (const [id, name] of Object.entries(KNOWN)) if (!(noArchive && id === "archive")) box.folders.set(`F-${id}`, { id: `F-${id}`, displayName: name, parentFolderId: "root" });
  const folderId = (name) => box.folders.has(name) ? name : box.folders.has(`F-${name}`) ? `F-${name}` : null;
  const note = (id, folder, removed = false) => { box.log.push({ id, folder, removed }); };

  box.put = ({ id = `M/${++count}+=`, folder = "inbox", from = "Ada <ada@example.test>", to = ["me@example.test"], cc = [], bcc = [], subject = "Hello", text = "Hello there", html = "", read = false, flagged = false, date = Date.now(), conversation = `c_${id}`, headers = [], files = [], quiet = false } = {}) => {
    box.mails.set(id, { id, folder: folderId(folder), date, change: 1, isRead: read, flagged, isDraft: folder === "drafts", subject, conversationId: conversation, internetMessageId: `<${id.replace(/\W/gu, "")}@example.test>`,
      from: person(from), toRecipients: to.map(person), ccRecipients: cc.map(person), bccRecipients: bcc.map(person), replyTo: [], headers, body: html ? { contentType: "html", content: html } : { contentType: "text", content: text }, bodyPreview: (text || "").slice(0, 100) });
    box.files.set(id, files.map((f, i) => ({ id: `A${i}`, kind: "fileAttachment", contentType: "application/octet-stream", isInline: false, ...f, bytes: Buffer.from(f.bytes || "") })));
    if (!quiet) note(id, folderId(folder));
    return id;
  };
  box.edit = (id, change) => { Object.assign(box.mails.get(id), change); note(id, box.mails.get(id).folder); };
  box.move = (id, folder) => { const m = box.mails.get(id); note(id, m.folder, true); m.folder = folderId(folder); note(id, m.folder); };
  box.remove = (id) => { note(id, box.mails.get(id).folder, true); box.mails.delete(id); };
  box.addFolder = (displayName, parent = "root") => { const id = `F${++count}==`; box.folders.set(id, { id, displayName, parentFolderId: parent === "root" ? "root" : folderId(parent) }); return id; };
  box.in = (folder) => [...box.mails.values()].filter((m) => m.folder === folderId(folder)).map((m) => m.id);

  const answer = (m, select) => {
    const all = { ...m, receivedDateTime: seconds(m.date), flag: { flagStatus: m.flagged ? "flagged" : "notFlagged" }, parentFolderId: m.folder, hasAttachments: box.files.get(m.id).some((f) => !f.isInline), internetMessageHeaders: m.headers };
    const wanted = select ? ["id", ...select.split(",")] : Object.keys(all).filter((k) => !["headers", "folder", "date", "change", "flagged", "internetMessageHeaders"].includes(k));
    return Object.fromEntries(wanted.filter((k) => all[k] !== undefined).map((k) => [k, all[k]]));
  };
  const lasting = ({ headers }) => /IdType="ImmutableId"/u.test(headers.prefer || "");
  const page = (list, url, size) => {
    const from = Number(url.searchParams.get("$skip") || 0), next = new URL(url);
    next.searchParams.set("$skip", from + size);
    return { value: list.slice(from, from + size), ...(from + size < list.length ? { "@odata.nextLink": next.href.replace("http://localhost", box.origin) } : {}) };
  };
  const mail = (handler) => (asked) => {
    if (!lasting(asked)) return refused(400, "TestNeedsImmutableIds");
    const m = box.mails.get(asked.match[1]);
    return m ? handler(m, asked) : refused(404, "ErrorItemNotFound");
  };

  // ---- folders ----
  box.route("GET", /^me\/mailFolders\/delta$/u, ({ url }) => ({ json: page([...box.folders.values()], url, 10) }));
  box.route("GET", /^me\/mailFolders\/(?!delta$)([^/]+)$/u, ({ match }) => {
    const f = box.folders.get(folderId(match[1]));
    return f ? { json: { ...f, totalItemCount: box.in(f.id).length, childFolderCount: [...box.folders.values()].filter((c) => c.parentFolderId === f.id).length } } : refused(404, "ErrorItemNotFound");
  });
  const make = (parent) => ({ json, match }) => {
    const under = parent ? "root" : folderId(match[1]);
    if (/^(?:inbox|outbox)$/iu.test(json.displayName) || [...box.folders.values()].some((f) => f.parentFolderId === under && f.displayName.toLowerCase() === json.displayName.toLowerCase())) return refused(409, "ErrorFolderExists");
    const id = box.addFolder(json.displayName, under);
    return { status: 201, json: box.folders.get(id) };
  };
  box.route("POST", /^me\/mailFolders$/u, make(true));
  box.route("POST", /^me\/mailFolders\/([^/]+)\/childFolders$/u, make(false));
  box.route("GET", /^me\/mailFolders\/([^/]+)\/childFolders$/u, ({ match }) => ({ json: { value: [...box.folders.values()].filter((f) => f.parentFolderId === folderId(match[1])) } }));
  const away = ({ match }) => { for (const id of box.in(match[1])) box.remove(id); return box.folders.delete(match[1]) ? { status: 204 } : refused(404, "ErrorItemNotFound"); };
  box.route("DELETE", /^me\/mailFolders\/([^/]+)$/u, away);
  box.route("POST", /^me\/mailFolders\/([^/]+)\/permanentDelete$/u, away);

  // ---- mails of a folder, and what changed in it ----
  const list = (folder) => ({ url, headers }) => {
    const q = url.searchParams, filter = q.get("$filter"), search = q.get("$search");
    if (search && (filter || q.get("$orderby"))) return refused(400, "SearchWithFilter");
    let found = [...box.mails.values()].filter((m) => !folder || m.folder === folder).sort((a, b) => b.date - a.date);
    for (const term of filter?.split(" and ") || []) {
      const [, key, op, value] = /^(\S+) (ge|le|lt|eq) (.+)$/u.exec(term), when = Date.parse(value);
      if (key === "receivedDateTime") found = found.filter((m) => (op === "ge" ? m.date >= when : op === "le" ? m.date <= when : m.date < when));
      else if (key === "isRead") found = found.filter((m) => String(m.isRead) === value);
      else if (key === "flag/flagStatus") found = found.filter((m) => m.flagged === (value === "'flagged'"));
      else return refused(400, "BadFilter");
    }
    if (q.get("$orderby") && filter && !filter.startsWith("receivedDateTime")) return refused(400, "InefficientFilter");
    if (search) {
      const words = JSON.parse(search);
      for (const [, not, key, quoted, op, day] of words.matchAll(/(NOT )?(?:(?:(from|to|subject):)?"([^"]*)"|received(>=|<)(\S+))/gu)) {
        if (op) { found = found.filter((m) => (op === "<" ? m.date < Date.parse(day) : m.date >= Date.parse(day))); continue; }
        const text = (m) => JSON.stringify({ from: m.from, to: m.toRecipients, subject: m.subject }[key] ?? [m.from, m.subject, m.body]).toLowerCase();
        found = found.filter((m) => text(m).includes(quoted.toLowerCase()) !== Boolean(not));
      }
    }
    return { json: page(found.map((m) => (lasting({ headers }) ? answer(m, q.get("$select")) : { ...answer(m, q.get("$select")), id: `short-${m.id}` })), url, Math.min(pageSize, Number(q.get("$top") || 10))) };
  };
  box.route("GET", /^me\/messages$/u, list(null));
  box.route("GET", /^me\/mailFolders\/([^/]+)\/messages$/u, (asked) => { const id = folderId(asked.match[1]); return id ? list(id)(asked) : refused(404, "ErrorItemNotFound"); });
  box.route("GET", /^me\/mailFolders\/([^/]+)\/messages\/delta$/u, ({ match, url, headers }) => {
    const folder = folderId(match[1]), q = url.searchParams;
    if (!folder) return refused(404, "ErrorItemNotFound");
    if (box.full) return refused(403, "ErrorQuotaExceeded", "The mailbox is full.");
    const token = /^(\w+)\.(\d+)\.(\d+)$/u.exec(q.get("$deltatoken") || q.get("$skiptoken") || "") || ["", "all", box.log.length, 0];
    const kind = token[1], start = Number(token[2]), from = Number(token[3]);
    if (kind === "since" && start < box.marksFrom) return refused(410, "SyncStateNotFound");
    const select = q.get("$select") || q.get("$s"), size = Math.min(pageSize, Number(/maxpagesize=(\d+)/u.exec(headers.prefer || "")?.[1] || 10));
    const link = (name, value) => `${box.origin}/v1.0/me/mailFolders/${encodeURIComponent(folder)}/messages/delta?$s=${encodeURIComponent(select || "")}&${name}=${value}`;
    let items, end;
    if (kind === "all") { items = [...box.mails.values()].filter((m) => m.folder === folder).sort((a, b) => b.date - a.date).map((m) => answer(m, select)); end = start; } else {
      const last = new Map();
      for (const e of box.log.slice(start)) if (e.folder === folder) { last.delete(e.id); last.set(e.id, e); }
      items = [...last.values()].map((e) => (e.removed || !box.mails.has(e.id) ? { id: e.id, "@removed": { reason: "deleted" } } : answer(box.mails.get(e.id), select))); end = box.log.length;
    }
    const more = from + size < items.length;
    return { json: { value: items.slice(from, from + size), ...(more ? { "@odata.nextLink": link("$skiptoken", `${kind}.${start}.${from + size}`) } : { "@odata.deltaLink": link("$deltatoken", `since.${end}.0`) }) } };
  });

  // ---- one mail ----
  box.route("GET", /^me\/messages\/(.+?)$/u, mail((m, { url }) => ({ json: answer(m, url.searchParams.get("$select")) })));
  box.route("PATCH", /^me\/messages\/(.+?)$/u, mail((m, { json }) => {
    if (json.bccRecipients) m.bccRecipients = json.bccRecipients;
    box.edit(m.id, { ...(json.isRead === undefined ? {} : { isRead: json.isRead }), ...(json.flag ? { flagged: json.flag.flagStatus === "flagged" } : {}) });
    return { json: answer(m) };
  }));
  box.route("POST", /^me\/messages\/(.+?)\/move$/u, mail((m, { json }) => { if (!folderId(json.destinationId)) return refused(404, "ErrorItemNotFound"); box.move(m.id, json.destinationId); return { status: 201, json: answer(m) }; }));
  box.route("DELETE", /^me\/messages\/(.+?)$/u, mail((m) => { box.remove(m.id); return { status: 204 }; }));
  box.route("POST", /^me\/messages\/(.+?)\/permanentDelete$/u, mail((m) => { box.remove(m.id); return { status: 204 }; }));

  // ---- files ----
  box.route("GET", /^me\/messages\/(.+?)\/attachments$/u, mail((m, { url }) => ({ json: { value: box.files.get(m.id).map((f) => ({ "@odata.type": `#microsoft.graph.${f.kind}`, id: f.id, name: f.name, contentType: f.contentType, size: f.bytes.length, isInline: f.isInline, ...(/contentId/u.test(url.searchParams.get("$select")) ? { contentId: f.contentId } : {}) })) } })));
  box.route("GET", /^me\/messages\/(.+?)\/attachments\/([^/]+)\/\$value$/u, mail((m, { match }) => { const f = box.files.get(m.id).find((x) => x.id === match[2]); return f ? { body: f.bytes } : refused(404, "ErrorItemNotFound"); }));
  box.route("POST", /^me\/messages\/(.+?)\/attachments$/u, mail((m, { json }) => {
    const bytes = Buffer.from(json.contentBytes, "base64");
    if (bytes.length >= 3 * 1024 * 1024) return refused(413, "RequestEntityTooLarge");
    box.files.get(m.id).push({ id: `A${box.files.get(m.id).length}`, kind: "fileAttachment", name: json.name, contentType: json.contentType, isInline: false, bytes });
    return { status: 201, json: { id: "A" } };
  }));
  box.route("POST", /^me\/messages\/(.+?)\/attachments\/createUploadSession$/u, mail((m, { json: { AttachmentItem: item } }) => {
    if (item.size < 3 * 1024 * 1024 && item.size < 3_000_000) return refused(400, "ErrorAttachmentSizeShouldNotBeLessThanMinimumSize");
    const id = `u${box.uploads.size}`;
    box.uploads.set(id, { mail: m.id, item, bytes: Buffer.alloc(0) });
    return { status: 201, json: { uploadUrl: box.uploadUrl || `${box.origin}/upload/${id}?authtoken=t`, nextExpectedRanges: ["0-"] } };
  }));
  box.upload = ({ url, headers, body }) => {
    const up = box.uploads.get(url.pathname.split("/").at(-1)), [, from, to, all] = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(headers["content-range"] || "") || [];
    if (headers.authorization) return refused(401, "AuthorizationNotAllowedHere");
    if (!up || Number(from) !== up.bytes.length || Number(to) - Number(from) + 1 !== body.length || Number(all) !== up.item.size) return refused(416, "BadRange");
    up.bytes = Buffer.concat([up.bytes, body]);
    if (up.bytes.length < up.item.size) return { json: { nextExpectedRanges: [String(up.bytes.length)] } };
    box.files.get(up.mail).push({ id: `A${box.files.get(up.mail).length}`, kind: "fileAttachment", name: up.item.name, contentType: up.item.contentType, isInline: false, bytes: up.bytes });
    return { status: 201 };
  };

  // ---- sending ----
  box.route("POST", /^me\/messages$/u, ({ text, headers }) => {
    if (headers["content-type"] !== "text/plain") return refused(400, "TestTakesMimeOnly");
    if (text.length > 4 * 1024 * 1024) return refused(413, "RequestEntityTooLarge");
    const [head, ...rest] = Buffer.from(text, "base64").toString().split("\r\n\r\n"), lines = head.replace(/\r\n[ \t]+/gu, " ").split("\r\n");
    const get = (name) => lines.find((l) => l.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim() || "", list = (name) => get(name).split(/,\s*/u).filter(Boolean);
    const id = box.put({ folder: "drafts", from: get("from"), to: list("to"), cc: list("cc"), bcc: box.dropsBcc ? [] : list("bcc"), subject: get("subject"), html: Buffer.from(rest.join(""), "base64").toString(), read: true, headers: lines.map((l) => ({ name: l.split(":")[0], value: l.slice(l.indexOf(":") + 1).trim() })) });
    box.mails.get(id).internetMessageId = box.ownMessageIds ? `<${id.replace(/\W/gu, "")}@prod.outlook.example>` : get("message-id");
    return { status: 201, json: answer(box.mails.get(id)) };
  });
  box.route("POST", /^me\/messages\/(.+?)\/send$/u, mail((m) => {
    if (!m.isDraft) return refused(400, "ErrorInvalidOperation");
    box.sent.push({ ...structuredClone({ ...m }), files: box.files.get(m.id).map((f) => ({ name: f.name, contentType: f.contentType, bytes: f.bytes })) });
    m.isDraft = false; m.date = Date.now();
    box.move(m.id, "sentitems");
    return { status: 202 };
  }));

  box.Provider = class extends MicrosoftProvider { static id = "outlook-test"; askAgainMs = 5; constructor() { super(); ms.connect(this); box.provider = this; } };
  box.day = 86_400_000;
  return box;
}
