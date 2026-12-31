const isoDay = (text) => { const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/u.exec(text); return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : null; };
const UNIT = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
/** "5M", "300k", "5" (MB, as a person means it) or a count of bytes. */
const bytesOf = (text) => { const m = /^(\d{1,12}(?:\.\d{1,3})?)([kmg])?b?$/iu.exec(text); return m ? Math.round(Number(m[1]) * (m[2] ? UNIT[m[2].toLowerCase()] : Number(m[1]) < 1024 ? UNIT.m : 1)) : null; };
const PLACES = { inbox: "inbox", sent: "sent", draft: "drafts", drafts: "drafts", archive: "archive", spam: "spam", junk: "spam", trash: "trash", bin: "trash", starred: "starred", snoozed: "snoozed", all: "all", anywhere: "anywhere" };

/** What one `name:value` asks, as fields of the query; null when it is none we know, and so is a word like any other. */
function asked(name, value) {
  switch (name) {
    case "from": case "to": case "cc": case "subject": case "filename": case "label": return { [name]: value };
    case "in": return PLACES[value.toLowerCase()] ? { place: PLACES[value.toLowerCase()] } : { label: value };
    case "has": return /^(?:attachment|attach|file)s?$/iu.test(value) ? { files: true } : null;
    case "is": return { unread: { unread: true }, read: { unread: false }, starred: { starred: true } }[value.toLowerCase()] || null;
    case "after": case "before": return isoDay(value) ? { [name]: isoDay(value) } : null;
    case "larger": case "smaller": return bytesOf(value) === null ? null : { [name]: bytesOf(value) };
    default: return null;
  }
}

/**
 * What a person types in the search field, taken apart once for the mails kept here and for the mail server: from:, to:, cc:,
 * subject:, filename: (more words in quotes), has:attachment, is:unread, is:read, is:starred, after: and before: a day, larger: and
 * smaller: (5M), in: a place, in: or label: a folder or label by its name, "words in this order", and plain words, which must
 * all be there. A minus before any of them: it must not be so. `without` has the words, `not` what else was asked with a minus,
 * `also` what was asked of the same thing once more (from:ann from:bob: both have to hold), and `rest` the text as Gmail reads it, without the places, which are asked by their ids.
 */
export function parseMailSearch(search) {
  const query = { text: String(search ?? "").trim(), words: [], without: [], not: [], also: [], rest: "" }, rest = [];
  for (const [whole, minus, key, quoted, plain] of query.text.matchAll(/(-)?(?:(from|to|cc|subject|filename|label|in|has|is|after|before|larger|smaller):)?(?:"([^"]*)"?|([^\s"]+))/giu)) {
    const value = (quoted ?? plain).trim(), name = key?.toLowerCase(), fields = name && value ? asked(name, value) : null;
    if (!value) continue;
    if (fields && minus) query.not.push(fields);
    else if (fields && Object.keys(fields).some((k) => query[k] !== undefined)) query.also.push(fields);
    else if (fields) Object.assign(query, fields);
    else (minus ? query.without : query.words).push(name ? `${name}:${value}` : value);
    if (fields?.place || fields?.label) continue;
    if (fields?.larger ?? fields?.smaller) rest.push(`${minus || ""}${name}:${fields.larger ?? fields.smaller}`);
    else rest.push(fields?.after || fields?.before ? `${minus || ""}${name}:${value.replace(/-/gu, "/")}` : whole);
  }
  query.rest = rest.join(" ");
  return query;
}

const says = (text) => /[\p{L}\p{N}]/u.test(text || ""), saysOrShows = (text) => says(text) || /\p{Extended_Pictographic}/u.test(text || ""); // the index of the words has no pictures

/** Whether anything is asked that a mail can fail: quote marks, a dot or an @ alone fit every mail. */
export function asksSomething(query) {
  const field = (f) => ["from", "to", "cc", "subject", "filename", "label", "after", "before"].some((k) => saysOrShows(f[k])) || Boolean(f.files || f.place) || f.unread !== undefined || f.starred !== undefined || f.larger > 0 || f.smaller !== undefined;
  return field(query) || [...query.words, ...query.without].some(says) || query.not.some((f) => !f.place && field(f)); // "not in Trash" fits every mail of the inbox
}

/** Words for the full-text index: the last characters of each may still be missing, as while typing. */
export const indexedWords = (words) => words.map((w) => `"${w.replace(/"/gu, '""')}"*`).join(" ");

const FILES = "json_each(CASE WHEN json_valid(m.attachments_json) THEN m.attachments_json ELSE '[]' END)";
/** The size the mail server said; a mail without one (Outlook, or written here) counts with its files. */
const SIZE = `MAX(COALESCE(m.size_bytes, 0), COALESCE((SELECT SUM(json_extract(value, '$.sizeBytes')) FROM ${FILES}), 0))`;
const like = (sql, text) => [sql, Array(sql.split("?").length - 1).fill(`%${String(text).replace(/[\\%_]/gu, "\\$&")}%`)];
const LIKE = "LIKE ? ESCAPE '\\'";

/** What is asked of the words of a mail, as [sql, params]: a mail server may read these differently, and what it finds counts too. */
export function textClauses({ from, to, cc, subject, after, before }) {
  return [
    from && like(`(m.from_name ${LIKE} OR m.from_email ${LIKE})`, from), to && like(`m.to_json ${LIKE}`, to), cc && like(`m.cc_json ${LIKE}`, cc), subject && like(`m.subject ${LIKE}`, subject),
    after && ["m.date >= ?", [new Date(after).toISOString()]], before && ["m.date <= ?", [new Date(before).toISOString()]]
  ].filter(Boolean);
}

/** What is a plain fact about a mail, as [sql, params]: it holds for every mail shown, also for one a mail server found. */
export function factClauses({ files, unread, starred, filename, larger, smaller }) {
  return [
    files && ["m.has_attachments = 1", []], unread !== undefined && ["m.is_unread = ?", [unread ? 1 : 0]], starred !== undefined && ["m.is_starred = ?", [starred ? 1 : 0]],
    filename && like(`EXISTS (SELECT 1 FROM ${FILES} WHERE json_extract(value, '$.filename') ${LIKE})`, filename),
    larger !== undefined && [`${SIZE} > ?`, [larger]], smaller !== undefined && [`${SIZE} < ?`, [smaller]]
  ].filter(Boolean);
}
