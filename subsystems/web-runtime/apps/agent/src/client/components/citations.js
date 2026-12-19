// Sources under an answer: the web pages the Assistant actually read this turn
// (web_fetch calls that ran), not every search hit. Each opens in the browser.

const MAX_SOURCES = 8;

const escapeHtml = (text) => String(text ?? "").replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);

export function sourcesFromActivity(activity) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(activity) ? activity : []) {
    if (entry?.toolName !== "web_fetch" || entry.outcome !== "executed") continue;
    const url = String(entry.args?.url || "");
    let parsed;
    try { parsed = new URL(url); } catch { continue; }
    if (!/^https?:$/u.test(parsed.protocol) || seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    const pathPart = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/$/u, "") : "";
    out.push({ url: parsed.href, host: parsed.hostname.replace(/^www\./u, ""), path: pathPart.length > 28 ? `${pathPart.slice(0, 27)}…` : pathPart });
    if (out.length >= MAX_SOURCES) break;
  }
  return out;
}

export function sourcesHtml(sources, t = (s) => s) {
  if (!sources.length) return "";
  const chips = sources.map((s, i) => `<button type="button" class="aga-source aga-shown-open" data-kind="link" data-target="${escapeHtml(s.url)}" title="${escapeHtml(s.url)}">`
    + `<span class="aga-source-n">${i + 1}</span><span class="aga-source-host">${escapeHtml(s.host)}</span>${s.path ? `<span class="aga-source-path">${escapeHtml(s.path)}</span>` : ""}</button>`).join("");
  return `<div class="aga-sources" role="list" aria-label="${escapeHtml(t("Sources"))}"><span class="aga-sources-label">${escapeHtml(t("Sources"))}</span>${chips}</div>`;
}
