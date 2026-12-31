import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { linkToSite, loginOrigin, plainAddress } from "./saved-login.js";

// Passwords from another password manager or browser, from the CSV file it exports. Errors carry a
// code only: never a line, a value or the parser's words.
const MAX_BYTES = 16 * 1024 * 1024;
const COLUMNS = {
  secret: ["password", "loginpassword", "pass"],
  username: ["username", "loginusername", "loginname", "user", "login", "userid"],
  email: ["email", "emailaddress"],
  url: ["url", "loginuri", "website", "websiteurl", "weburl", "websiteaddress", "site", "address", "uri", "hostname"],
  label: ["name", "title", "account", "label", "entry"],
  note: ["note", "notes", "extra", "comment", "comments"],
  code: ["totp", "logintotp", "otpauth", "otpsecret", "otpurl", "otp", "twofactorcode"]
};

const refuse = code => Object.assign(new Error(code), { code });

/** The rows of a CSV file: quoted cells may hold separators, line ends and doubled quotes. */
export function csvRows(text) {
  const first = text.slice(0, text.search(/[\r\n]/u) >>> 0);
  const separator = [",", ";", "\t"].map(mark => [first.split(mark).length, mark]).sort((a, b) => b[0] - a[0])[0][1];
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) {
      if (char !== "\"") cell += char;
      else if (text[at + 1] === "\"") { cell += char; at += 1; }
      else quoted = false;
    } else if (char === "\"" && !cell) quoted = true;
    else if (char === separator) { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[at + 1] === "\n") at += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += char;
  }
  if (quoted) throw refuse("IMPORT_FILE_DAMAGED"); // cut in the middle of a cell
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(cells => cells.some(Boolean));
}

/** { logins: [{label, username, url, secret}], withoutPassword, leftOut } of an exported file's text. */
export function readLogins(text) {
  const [head = [], ...rows] = csvRows(text);
  const names = head.map(name => name.toLowerCase().replace(/[^a-z0-9]/gu, ""));
  const column = Object.fromEntries(Object.entries(COLUMNS).map(([field, known]) => [field, known.map(name => names.indexOf(name)).find(index => index >= 0) ?? -1]));
  if (column.secret < 0 || (column.url < 0 && column.label < 0 && column.username < 0)) throw refuse("IMPORT_NOT_PASSWORDS");
  const logins = [];
  let withoutPassword = 0, leftOut = 0;
  for (const cells of rows) {
    const value = field => column[field] < 0 ? "" : cells[column[field]] ?? "";
    if (value("note").trim() || value("code").trim()) leftOut += 1;
    if (!value("secret")) { withoutPassword += 1; continue; }
    const addresses = value("url").split(/[\s,]+/u).filter(Boolean); // some managers keep several
    const url = plainAddress(addresses.find(loginOrigin) || value("url"));
    const username = (value("username").trim() || value("email").trim()).slice(0, 512);
    const label = value("label").trim() || (loginOrigin(url) ? new URL(loginOrigin(url)).hostname : url) || username;
    logins.push({ label: label.slice(0, 256), username, url, secret: value("secret") });
  }
  return { logins, withoutPassword, leftOut };
}

/** Reads the file, once. The bytes are wiped afterwards. */
export async function readLoginFile(file) {
  let handle, bytes;
  try {
    // Not blocking: a pipe with a CSV name must not hold the service.
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) throw refuse("IMPORT_NOT_PASSWORDS");
    if (info.size > MAX_BYTES) throw refuse("IMPORT_TOO_BIG");
    bytes = await handle.readFile();
  } catch (error) {
    throw error.code?.startsWith("IMPORT_") ? error : refuse("IMPORT_FILE_UNREADABLE");
  } finally { await handle?.close().catch(() => {}); }
  try {
    let text;
    const wide = bytes[0] === 0xff && bytes[1] === 0xfe;
    try { text = new TextDecoder(wide ? "utf-16le" : "utf-8", { fatal: true }).decode(bytes); }
    catch { throw refuse("IMPORT_NOT_PASSWORDS"); }
    const read = readLogins(text);
    if (!read.logins.length) throw refuse("IMPORT_EMPTY");
    return read;
  } finally { bytes.fill(0); }
}

/** Sorts a file's logins by what the keyring already has: { fresh, different: [{id, secret}], same }. */
export function compareLogins(logins, items) {
  // Looked up, not searched: a file may hold thousands of rows. One key for what is the same login
  // (as sameLogin says) or, without a site, the same entry.
  const keyOf = ({ label, attributes: a = {} }) => JSON.stringify(a.origin ? [a.origin, String(a.username || ""), a.browserProfileId ?? "default"]
    : ["", label, String(a.username || ""), String(a.url || "")]);
  const withSecret = (key, secret) => JSON.stringify([key, secret]);
  const saved = new Map(), exact = new Set(), plain = new Set(), freshKeys = new Set(), changed = new Set();
  const note = item => {
    exact.add(withSecret(keyOf(item), item.secret));
    if (!item.attributes?.origin) plain.add(withSecret(item.label, item.secret));
  };
  for (const item of items) {
    const key = keyOf(item);
    saved.set(key, [...(saved.get(key) || []), item]);
    note(item);
  }
  const fresh = [], different = [];
  let same = 0;
  const add = entry => { fresh.push(entry); freshKeys.add(keyOf(entry)); note(entry); };
  for (const { label, username, url, secret } of logins) {
    const attributes = linkToSite({ ...(username ? { username } : {}), ...(url ? { url } : {}) });
    const entry = { label, secret, attributes }, key = keyOf(entry);
    if (exact.has(withSecret(key, secret))) { same += 1; continue; }
    // The second password of one login, put away without its site by an earlier import of the same file.
    const { origin, kind, ...rest } = attributes, second = { label: `${label} (2)`.slice(0, 260), secret, attributes: rest };
    if (origin && plain.has(withSecret(second.label, secret))) { same += 1; continue; }
    const there = saved.get(key) || [];
    if (origin && there.length === 1 && !changed.has(there[0].id)) { changed.add(there[0].id); different.push({ id: there[0].id, secret }); continue; }
    // A second password for the same login in one file: kept, but not offered in the Browser, which
    // can't tell the two apart. Nothing is dropped.
    if (origin && (there.length || freshKeys.has(key))) add(second);
    else add(entry);
  }
  return { fresh, different, same };
}
