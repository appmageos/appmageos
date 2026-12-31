// Gmail in memory for tests: the Google provider itself runs, only its requests are answered here. Nothing leaves the computer.
import GoogleProvider from "../../src/server/accounts/providers/GoogleProvider.js";
import { providerAnswerError } from "../../src/server/accounts/accountFailure.js";

const b64 = (text) => Buffer.from(text).toString("base64url");
const day = 86_400_000;

export function fakeGmail({ pageSize = 500 } = {}) {
  const gmail = { mails: new Map(), history: [], historyId: 1000, oldestHistory: 0, requests: [], plan: {}, sent: [] };
  const note = (record) => { gmail.historyId += 1; gmail.history.push({ id: gmail.historyId, ...record }); };
  let count = 0;
  /** A mail arrives (or was always there: { quiet: true }). `parts` are more MIME parts, as Gmail lists them. */
  gmail.put = ({ id = `m${++count}`, threadId = `t_${id}`, labels = ["INBOX", "UNREAD"], from = "Ada <ada@example.test>", to = "me@example.test", subject = "Hello", text = "Hello there", html = "", headers = [], parts = [], date = Date.now(), quiet = false } = {}) => {
    const body = [{ partId: "0", mimeType: "text/plain", filename: "", headers: [], body: { size: text.length, data: b64(text) } }, ...(html ? [{ partId: "1", mimeType: "text/html", filename: "", headers: [], body: { size: html.length, data: b64(html) } }] : []), ...parts];
    gmail.mails.set(id, { id, threadId, labelIds: [...labels], snippet: text.slice(0, 100), internalDate: String(date), sizeEstimate: 1000,
      payload: { mimeType: "multipart/mixed", partId: "", filename: "", headers: [{ name: "Message-ID", value: `<${id}@example.test>` }, { name: "From", value: from }, { name: "To", value: to }, { name: "Subject", value: subject }, ...headers], body: { size: 0 }, parts: body } });
    if (!quiet) note({ messagesAdded: [{ message: { id, threadId, labelIds: [...labels] } }] });
    return id;
  };
  gmail.label = (id, add = [], remove = []) => {
    const m = gmail.mails.get(id);
    m.labelIds = [...new Set([...m.labelIds.filter((l) => !remove.includes(l)), ...add])];
    if (add.length) note({ labelsAdded: [{ message: { id, labelIds: m.labelIds }, labelIds: add }] });
    if (remove.length) note({ labelsRemoved: [{ message: { id, labelIds: m.labelIds }, labelIds: remove }] });
  };
  gmail.remove = (id) => { gmail.mails.delete(id); note({ messagesDeleted: [{ message: { id } }] }); };
  gmail.labels = [{ id: "INBOX", name: "INBOX", type: "system" }];
  gmail.addLabel = (name, id = `Label_${gmail.labels.length}`) => { gmail.labels.push({ id, name, type: "user", labelListVisibility: "labelShow" }); return id; };
  gmail.files = new Map(); // attachmentId -> bytes

  const get = (url) => {
    const path = url.pathname.replace("/gmail/v1/users/me/", ""), q = url.searchParams;
    if (path === "profile") return { emailAddress: "me@example.test", historyId: String(gmail.historyId) };
    if (path === "labels") return { labels: structuredClone(gmail.labels) };
    if (path === "history") {
      const start = Number(q.get("startHistoryId"));
      if (start < gmail.oldestHistory) throw providerAnswerError(404, { error: { message: "Requested entity was not found." } });
      const all = gmail.history.filter((h) => h.id > start), from = Number(q.get("pageToken") || 0), page = all.slice(from, from + 100);
      return { history: page, historyId: String(gmail.historyId), ...(from + 100 < all.length ? { nextPageToken: String(from + 100) } : {}) };
    }
    if (path === "messages") {
      const label = q.get("labelIds"), search = q.get("q") || "";
      let found = [...gmail.mails.values()].sort((a, b) => b.internalDate - a.internalDate);
      if (label) found = found.filter((m) => m.labelIds.includes(label));
      if (q.get("includeSpamTrash") !== "true") found = found.filter((m) => !m.labelIds.some((l) => l === "TRASH" || l === "SPAM"));
      for (const word of search.split(/\s+/u).filter(Boolean)) {
        const before = /^before:(\d+)$/u.exec(word);
        found = found.filter((m) => (before ? Number(m.internalDate) < before[1] * 1000 : JSON.stringify([m.snippet, m.payload.headers]).toLowerCase().includes(word.toLowerCase())));
      }
      const from = Number(q.get("pageToken") || 0), size = Math.min(pageSize, Number(q.get("maxResults") || 100)), page = found.slice(from, from + size);
      return { messages: page.map(({ id, threadId }) => ({ id, threadId })), ...(from + size < found.length ? { nextPageToken: String(from + size) } : {}) };
    }
    const file = /^messages\/([^/]+)\/attachments\/(.+)$/u.exec(path);
    if (file) return { data: gmail.files.get(decodeURIComponent(file[2])).toString("base64url") };
    const mail = gmail.mails.get(decodeURIComponent(path.split("/")[1]));
    if (!mail) throw providerAnswerError(404, { error: { message: "Requested entity was not found." } });
    return structuredClone(mail);
  };
  const post = (url, body) => {
    const place = url.pathname.replace("/gmail/v1/users/me/", "");
    if (place === "labels") {
      const { name } = JSON.parse(body);
      if (gmail.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) throw providerAnswerError(409, { error: { message: "Label name exists or conflicts" } });
      return { id: gmail.addLabel(name), name };
    }
    if (place === "messages/batchDelete") { for (const id of JSON.parse(body).ids) gmail.remove(id); return {}; }
    const [, id, action] = url.pathname.replace("/gmail/v1/users/me/", "").split("/");
    if (id === "send") { gmail.sent.push(body); return { id: gmail.put({ id: `s${gmail.sent.length}`, labels: ["SENT"] }), threadId: "t" }; }
    if (!gmail.mails.has(id)) throw providerAnswerError(404, { error: { message: "Requested entity was not found." } });
    if (action === "modify") { const { addLabelIds, removeLabelIds } = JSON.parse(body); gmail.label(id, addLabelIds, removeLabelIds); }
    if (action === "trash") gmail.label(id, ["TRASH"], ["INBOX"]);
    if (action === "untrash") gmail.label(id, [], ["TRASH"]);
    return { id };
  };
  const ask = async (method, address, token, work) => {
    const url = new URL(address);
    gmail.requests.push(`${method} ${url.pathname.replace("/gmail/v1/users/me/", "")}${url.search}`);
    const failure = await gmail.plan.fail?.(method, url);
    if (failure) throw failure;
    if (token !== "good") throw providerAnswerError(401, { error: { message: "Request had invalid authentication credentials." } });
    return work(url);
  };
  gmail.Provider = class extends GoogleProvider {
    static id = "gmail-test";
    async _httpGet(url, token) { return ask("GET", url, token, get); }
    async _httpPost(url, body, _type, token) { return ask("POST", url, token, (u) => post(u, body)); }
    async _httpDelete(url, token) {
      return ask("DELETE", url, token, (u) => {
        const id = decodeURIComponent(u.pathname.split("/").at(-1));
        gmail.labels = gmail.labels.filter((l) => l.id !== id);
        for (const m of gmail.mails.values()) m.labelIds = m.labelIds.filter((l) => l !== id);
        return {};
      });
    }
    async refreshToken() { if (gmail.plan.revoked) throw Object.assign(new Error("Token has been expired or revoked."), { status: 400, oauthError: "invalid_grant" }); return { accessToken: "good" }; }
  };
  gmail.day = day;
  return gmail;
}
