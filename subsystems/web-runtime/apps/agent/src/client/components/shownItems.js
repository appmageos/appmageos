// shownItems -- what the Assistant put on the voice card (tool `show`), rendered again
// in the full window's conversation. History keeps the model's raw arguments, so the same bounds
// as the server's normalizeShowItem are applied here before anything is drawn.

const KINDS = ["list", "table", "text", "code", "link", "file", "image"];

export function normalizeShown(args = {}) {
  const kind = String(args?.kind || "");
  const title = String(args?.title || "").trim().slice(0, 120);
  if (!KINDS.includes(kind) || !title) return null;
  const item = { kind, title };
  if (kind === "list") {
    item.items = (Array.isArray(args.items) ? args.items : []).map((x) => String(x).slice(0, 200)).filter(Boolean).slice(0, 12);
    return item.items.length ? item : null;
  }
  if (kind === "table") {
    item.rows = (Array.isArray(args.rows) ? args.rows : []).filter(Array.isArray).slice(0, 12).map((r) => r.slice(0, 5).map((c) => String(c ?? "").slice(0, 80)));
    return item.rows.length >= 2 ? item : null;
  }
  if (kind === "text" || kind === "code") {
    item.text = String(args.text || "").slice(0, 1500);
    return item.text.trim() ? item : null;
  }
  if (kind === "link" || kind === "image") {
    try {
      const url = new URL(String(args.url || ""));
      if (url.protocol !== "https:") return null;
      item.url = url.href;
      return item;
    } catch { return null; }
  }
  const path = String(args.path || "").trim();
  if (!path || (!path.startsWith("/") && !path.startsWith("~/"))) return null;
  item.path = path.slice(0, 1024);
  return item;
}

/** The items a turn's tool activity actually showed (refused or failed calls are skipped). */
export function shownFromActivity(activity) {
  if (!Array.isArray(activity)) return [];
  return activity
    .filter((a) => a?.toolName === "show" && (a.outcome === "executed" || a.outcome === "success" || a.ok === true))
    .map((a) => normalizeShown(a.args || a.arguments))
    .filter(Boolean);
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

export function shownItemsHtml(items, t = (s) => s) {
  return items.map((item) => {
    let body;
    if (item.kind === "list") body = `<ul>${item.items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
    else if (item.kind === "table") body = `<table>${item.rows.map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join("")}</tr>`).join("")}</table>`;
    else if (item.kind === "code") body = `<pre>${esc(item.text)}</pre>`;
    else if (item.kind === "text") body = `<p>${esc(item.text)}</p>`;
    else if (item.kind === "image") body = `<img src="${esc(item.url)}" alt="${esc(item.title)}" referrerpolicy="no-referrer" loading="lazy">`;
    else {
      const target = item.kind === "link" ? item.url : item.path;
      body = `<p class="aga-shown-target">${esc(target)}</p><button type="button" class="aga-shown-open" data-kind="${item.kind}" data-target="${esc(target)}">${esc(t(item.kind === "link" ? "Open in the browser" : "Open"))}</button>`;
    }
    return `<figure class="aga-shown" data-kind="${item.kind}"><figcaption><i class="bi bi-display" aria-hidden="true"></i> ${esc(item.title)}</figcaption>${body}</figure>`;
  }).join("");
}
