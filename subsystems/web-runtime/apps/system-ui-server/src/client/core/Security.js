const secLog = (typeof window !== "undefined" && window.Logger) ? new window.Logger("Security") : (console || { error() {}, warn() {} });
// framework/src/client/core/Security.js

/**
 * Wrapper class to mark a string as safe (trusted HTML).
 * Content inside this will NOT be escaped by the html`` tag.
 */
export class SafeHtml {
    constructor(content) {
        this.content = content;
    }
    toString() {
        return this.content;
    }
}

/**
 * Standard HTML Entity Escaping for text content.
 * Handles: &, <, >, ", '
 * Safe to use for text content and DOUBLE-QUOTED attributes.
 */
export function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[&<>"']/g, function (m) {
        return {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        }[m];
    });
}

/**
 * Attribute-specific escaping (stricter than content escaping).
 * Use this when you want extra safety for attribute values, especially
 * if you are unsure about quoting (though you should always quote).
 */
export function escapeAttr(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '&#10;')
        .replace(/\r/g, '&#13;')
        .replace(/\t/g, '&#9;');
}

/**
 * Validates if a URL is safe (blocks javascript:, data:, vbscript: protocols).
 * Returns true if safe, false otherwise.
 */
export function isSafeUrl(url) {
    if (!url) return true;
    const str = String(url).trim().toLowerCase();
    // Block dangerous protocols
    return !str.match(/^(javascript|data|vbscript|file):/i);
}

/**
 * Sanitizes a URL by returning it if safe, or '#' if dangerous.
 */
export function sanitizeUrl(url) {
    if (!url) return '';
    return isSafeUrl(url) ? url : '#';
}

/**
 * Tagged Template Literal function for safe HTML construction.
 * Usage: html`<div>${unsafeVar}</div>`
 * 
 * - Strings are automatically escaped via escapeHtml.
 * - Arrays are joined and each element is processed.
 * - SafeHtml instances are injected raw.
 * - Null/Undefined become empty strings.
 */
export function html(strings, ...values) {
    let result = "";
    strings.forEach((string, i) => {
        result += string;
        if (i < values.length) {
            const val = values[i];
            if (val instanceof SafeHtml) {
                result += val.toString();
            } else if (Array.isArray(val)) {
                result += val.map(v => (v instanceof SafeHtml ? v.toString() : escapeHtml(v))).join('');
            } else {
                result += escapeHtml(val);
            }
        }
    });
    return new SafeHtml(result);
}

/**
 * Sanitizes raw HTML (e.g. from Markdown or user input) using DOMPurify.
 * Returns a SafeHtml object ready for injection.
 */
export function sanitize(dirtyHtml, config = {}) {
    if (!window.DOMPurify) {
        secLog.error("Security Error: DOMPurify is not loaded. Returning escaped HTML for safety.");
        return new SafeHtml(escapeHtml(dirtyHtml));
    }

    const defaultConfig = {
        ALLOWED_TAGS: [
            'b', 'i', 'em', 'strong', 'a', 'p', 'br', 'hr',
            'ul', 'ol', 'li', 'code', 'pre', 'blockquote',
            'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
            'span', 'div', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
            'img', 'video', 'source' // Added media tags
        ],
        ALLOWED_ATTR: [
            'href', 'target', 'class', 'id', 'rel', 'src', 'alt', 'title', 'width', 'height', 'controls'
        ],
        ALLOW_DATA_ATTR: false,
        FORCE_BODY: true, 
        ADD_ATTR: ['target'], // Ensures target is allowed if present
        ...config
    };

    const clean = window.DOMPurify.sanitize(dirtyHtml, defaultConfig);
    return new SafeHtml(clean);
}

/** Formatting a markdown text may write as tags, only without attributes. Any other tag is shown as text. */
const PLAIN_TAGS = "b|strong|i|em|u|s|del|sub|sup|kbd|mark|small|code|br|details|summary";
const PLAIN_TAG = new RegExp(`&lt;(/?)(${PLAIN_TAGS})\\s*/?&gt;`, "giu");
const LINK_SCHEMES = new Set(["http:", "https:", "mailto:", "tel:"]);
const RASTER_DATA = /^data:image\/(?:png|jpe?g|webp|gif|bmp);base64,[a-z0-9+/=]+$/iu;
/** What sanitised HTML may hold: formatting and links. Nothing in it loads, runs or submits. */
const UNTRUSTED_HTML = {
  ALLOWED_TAGS: ["b", "strong", "i", "em", "u", "s", "del", "sub", "sup", "kbd", "mark", "small", "a", "p", "br", "hr", "ul", "ol", "li", "dl", "dt", "dd", "code", "pre",
    "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "span", "div", "table", "thead", "tbody", "tr", "th", "td", "details", "summary", "img", "button"],
  ALLOWED_ATTR: ["href", "target", "rel", "class", "title", "alt", "start", "align", "colspan", "rowspan", "open", "src", "type", "data-remote-image", "data-alt"],
  ADD_ATTR: [], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
};

function webAddress(value, base = undefined) {
  try { return new URL(String(value ?? "").trim(), base); } catch { return null; }
}

/** A link's address when it may be opened (http, https, mailto, tel, or a place in the page), else "". */
export function safeLink(value) {
  const raw = String(value ?? "").trim();
  if (raw.startsWith("#")) return raw;
  const url = webAddress(raw);
  return url && LINK_SCHEMES.has(url.protocol) ? url.href : "";
}

/**
 * A picture from outside: a button that names its site. A person's click loads it
 * (RemoteImages.js); nothing is asked of the site before that.
 */
export function remoteImageHtml(address, { alt = "", t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (whole, name) => values[name] ?? whole) } = {}) {
  const url = webAddress(address);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return escapeHtml(alt);
  const label = t("Load image from {host}", { host: url.host });
  return `<button type="button" class="os-remote-image" data-remote-image="${escapeHtml(url.href)}" data-alt="${escapeHtml(alt)}" title="${escapeHtml(url.href)}">${escapeHtml(alt ? `${alt} · ${label}` : label)}</button>`;
}

/** A picture's address when showing it asks no other computer: a path of this origin, or an inline raster picture; else "". */
export function ownPicture(value) {
  const raw = String(value ?? "").trim();
  return RASTER_DATA.test(raw) || /^\/(?![\/\\])[^\s\\]*$/u.test(raw) ? raw : "";
}

function markdownRenderer({ t, pictures, resolveLink }) {
  return {
    html({ text }) { return escapeHtml(text).replace(PLAIN_TAG, "<$1$2>"); },
    image({ href, text }) { if (!pictures) return ""; return RASTER_DATA.test(href) ? `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}">` : remoteImageHtml(href, { alt: text, t }); },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      const to = resolveLink(href);
      const away = /^https?:/iu.test(to);
      return to ? `<a href="${escapeHtml(to)}"${title ? ` title="${escapeHtml(title)}"` : ""}${away ? ' target="_blank" rel="noopener noreferrer"' : ""}>${inner}</a>` : inner;
    },
    checkbox({ checked }) { return checked ? "☑ " : "☐ "; },
  };
}

/** A form another app asked the system to show: fields and text stay; nothing loads, runs or frames. */
export function sanitizeFormHtml(html) {
  const purify = globalThis.window?.DOMPurify;
  if (typeof purify?.sanitize !== "function") return escapeHtml(html);
  return String(purify.sanitize(String(html ?? ""), {
    USE_PROFILES: { html: true }, SANITIZE_DOM: false, // field names such as "name" are the form's own
    FORBID_TAGS: ["style", "iframe", "frame", "object", "embed", "link", "meta", "base", "img", "picture", "video", "audio", "source"],
    FORBID_ATTR: ["srcset", "action", "formaction"],
  }));
}

const vendorLoading = new Map();
/** Adds one vendored script to the page once, unless what it brings is `there`; a failed load can be tried again. */
function loadVendor(name, src, doc, there = () => Boolean(globalThis.window?.[name])) {
  if (there()) return Promise.resolve();
  if (!vendorLoading.has(name)) vendorLoading.set(name, new Promise((resolve, reject) => {
    const script = doc.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => { vendorLoading.delete(name); reject(new Error(`${src} did not load`)); };
    doc.head.appendChild(script);
  }));
  return vendorLoading.get(name);
}

/** The sanitiser alone, enough for `format: "html"` and forms. Every page loads it at start (ApplicationClient). */
export async function loadSanitizer(doc = globalThis.document) { await loadVendor("DOMPurify", "/vendor/purify.min.js", doc); }

/** The page's markdown parser. The editor's script (tiptap.js) puts a smaller `marked` in its place, without the Marked we need, so ours is kept. */
const parserOf = new WeakMap();
function markdownParser() {
  const page = globalThis.window;
  if (page?.marked?.Marked) parserOf.set(page, page.marked);
  return page ? parserOf.get(page) || null : null;
}

/** The markdown parser and the sanitiser; renderUntrusted shows plain text until they are there. */
export async function loadUntrustedRenderer(doc = globalThis.document) {
  await Promise.all([loadVendor("marked", "/vendor/marked.js", doc, () => Boolean(markdownParser())).then(markdownParser), loadSanitizer(doc)]);
}

/**
 * The one way text from a model, mail, chat, store, file or any other program becomes markup.
 * `format`: "markdown" (tags in it are shown as text, but for plain formatting), or "html" (kept to
 * formatting and links). `resolveLink` answers which address a link gets ("" = none). Pictures from outside become a button (remoteImageHtml).
 * Without the parser or the sanitiser the text is shown as it is. Returns a string for innerHTML.
 */
export function renderUntrusted(text, { format = "markdown", breaks = true, pictures = true, resolveLink = safeLink, t = undefined } = {}) {
  const source = String(text ?? "");
  const plain = () => `<p>${escapeHtml(source).replace(/\n/g, "<br>")}</p>`;
  const lib = format === "markdown" ? markdownParser() : null;
  let out = source;
  if (format === "markdown") {
    if (!lib?.Marked) return plain();
    try { out = new lib.Marked({ gfm: true, breaks, renderer: markdownRenderer({ t, pictures, resolveLink }) }).parse(source); } catch (error) {
      secLog.warn("Markdown could not be rendered; shown as text", { error: error?.message });
      return plain();
    }
  }
  const purify = globalThis.window?.DOMPurify;
  if (typeof purify?.sanitize !== "function") {
    secLog.error("The sanitiser is not loaded; text shown without formatting");
    return plain();
  }
  // Rendered markdown holds only our own <img> (inline data); HTML from outside keeps no picture and no button.
  const limits = format === "markdown" ? UNTRUSTED_HTML : { ...UNTRUSTED_HTML, ALLOWED_TAGS: UNTRUSTED_HTML.ALLOWED_TAGS.filter((tag) => tag !== "img" && tag !== "button") };
  // A class of ours would give outside HTML our look: only the language of a code block stays, and our own picture button.
  const ours = format === "markdown" ? /^(?:language-[\w+#.-]+|os-remote-image)$/u : /^language-[\w+#.-]+$/u;
  const keepClass = (_node, data) => {
    if (data.attrName !== "class") return;
    data.attrValue = String(data.attrValue).split(/\s+/u).filter((name) => ours.test(name)).join(" ");
    if (!data.attrValue) data.keepAttr = false;
  };
  purify.addHook("uponSanitizeAttribute", keepClass);
  try { return String(purify.sanitize(out, limits)); } finally { purify.removeHook("uponSanitizeAttribute", keepClass); }
}

/**
 * Helper to mark a string as trusted manually.
 * ⚠️ USE WITH EXTREME CAUTION.
 */
export function trust(str) {
    return new SafeHtml(str);
}

/**
 * Validates and sanitizes CSS for inline styles.
 */
export function sanitizeStyle(cssText) {
    if (!cssText) return '';
    const str = String(cssText).toLowerCase();
    
    const dangerousPatterns = [
        /javascript:/i,
        /expression\s*\(/i,
        /import/i,
        /@import/i,
        /behavior:/i,
        /binding:/i,
        /-moz-binding:/i
    ];
    
    for (const pattern of dangerousPatterns) {
        if (pattern.test(str)) {
            secLog.warn('Potentially unsafe CSS detected:', cssText);
            return '';
        }
    }
    
    return cssText;
}

/**
 * Safely constructs a data URL for images.
 */
export function createSafeImageDataUrl(base64Data, mimeType = 'image/png') {
    const allowedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/svg+xml'];
    
    if (!allowedTypes.includes(mimeType.toLowerCase())) {
        secLog.error('Invalid image MIME type:', mimeType);
        return '';
    }
    
    if (!/^[A-Za-z0-9+/=]+$/.test(base64Data)) {
        secLog.error('Invalid base64 data');
        return '';
    }
    
    return `data:${mimeType};base64,${base64Data}`;
}

export const Security = {
    SafeHtml,
    escapeHtml,
    escapeAttr,
    isSafeUrl,
    sanitizeUrl,
    html,
    sanitize,
    trust,
    sanitizeStyle,
    createSafeImageDataUrl
};

export default Security;