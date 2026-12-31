// What a person does inside a web page -- read it, follow a link, type into a field,
// click, submit, scroll -- for the Browser app's commands. Each action runs one fixed script
// below in the tab's own WebView (evaluate_js); callers never supply script text. Page content
// is untrusted: results say so, and secret fields (passwords, card numbers, one-time codes) are
// never typed into.

/**
 * The points where a person, not the Assistant, acts: a human check (CAPTCHA, "verify
 * you are human", a challenge page) and a sign-in provider's consent ("Continue as…", "Allow",
 * "Authorize"), which shares the person's identity. Recognised generically, by the challenge's
 * frame origin or markers and by the provider page's address plus its words, never by one site's
 * selectors. Runs inside the page (serialized with toString(); self-contained).
 * @returns {{ kind: "challenge", vendor: string, blocking: boolean } | { kind: "consent", provider: string, app: string|null, data: string[] } | null}
 */
function humanGate(scope) {
  const doc = scope || document;
  const clean = (text, max) => String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
  const shown = (el) => { try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
  // Human checks: the challenge's own frame, its widget container, or its page.
  const FRAMES = [
    [/(^|\.)(google\.com|recaptcha\.net)\/recaptcha\/(api2|enterprise)\/(anchor|bframe)/i, "reCAPTCHA"],
    [/(^|\.)hcaptcha\.com\//i, "hCaptcha"],
    [/challenges\.cloudflare\.com\//i, "Cloudflare Turnstile"],
    [/(arkoselabs\.com|funcaptcha\.com)\//i, "Arkose"],
    [/captcha-delivery\.com\//i, "DataDome"],
    [/\/(captcha|challenge)s?[/?]/i, "a human check"],
  ];
  for (const frame of doc.querySelectorAll("iframe")) {
    const src = String(frame.getAttribute("src") || "");
    const hit = FRAMES.find(([re]) => re.test(src));
    // reCAPTCHA v3 / invisible badges score in the background: noted, not a hand-off.
    if (hit && shown(frame)) return { kind: "challenge", vendor: hit[1], blocking: !/size=invisible/i.test(src) };
  }
  if (doc.querySelector("#challenge-form, #challenge-running, #cf-challenge-running, .cf-turnstile, .h-captcha, .g-recaptcha:not([data-size=invisible]), [data-callback][data-sitekey], #px-captcha, #arkose, #FunCaptcha"))
    return { kind: "challenge", vendor: "a human check", blocking: true };
  const text = clean(doc.body ? doc.body.innerText : "", 4000);
  if (/\b(verify (that )?you('| a)re (a )?human|are you a robot|i'?m not a robot|press (&|and) hold|select all (images|squares) with|complete the security check|checking (if the site connection is secure|your browser))\b/i.test(text)
    || /^just a moment/i.test(document.title || ""))
    return { kind: "challenge", vendor: "a human check", blocking: true };
  // Consent: a sign-in provider's page (or any OAuth authorize address) asking to share.
  let url;
  try { url = new URL(location.href); } catch { return null; }
  const host = url.hostname.toLowerCase();
  const PROVIDERS = [
    [/(^|\.)accounts\.google\.com$/, "Google"], [/(^|\.)github\.com$/, "GitHub"], [/(^|\.)appleid\.apple\.com$/, "Apple"],
    [/(^|\.)(login\.microsoftonline\.com|login\.live\.com|login\.microsoft\.com)$/, "Microsoft"], [/(^|\.)facebook\.com$/, "Facebook"],
    [/(^|\.)(x|twitter)\.com$/, "X"], [/(^|\.)linkedin\.com$/, "LinkedIn"], [/(^|\.)discord\.com$/, "Discord"], [/(^|\.)gitlab\.com$/, "GitLab"],
    [/(^|\.)slack\.com$/, "Slack"], [/(^|\.)amazon\.[a-z.]+$/, "Amazon"], [/(^|\.)yahoo\.com$/, "Yahoo"],
  ];
  const named = PROVIDERS.find(([re]) => re.test(host));
  const q = url.searchParams;
  const oauth = q.has("client_id") && (q.has("redirect_uri") || q.has("response_type") || q.has("scope"))
    || /\/(oauth2?|authorize|consent|dialog\/oauth|signin\/oauth|o\/oauth2)(\/|$)/i.test(url.pathname);
  if (!named && !oauth) return null;
  const CONSENT = /\b(wants to (access|use)|would like to|is requesting|requests? (access|permission)|will (be able to|allow|receive|share)|share (your|the following)|continue as|continue to|sign in to .{1,60} with|authori[sz]e .{1,60}|allow .{1,60} to|by continuing, .{1,80} will)\b/i;
  if (!CONSENT.test(text)) return null;
  // The app asking: the usual phrasings on provider consent pages.
  const app = (/(?:^|\. )(.{2,60}?) (?:wants to (?:access|use)|would like to|is requesting)/i.exec(text)
    || /\b(?:continue to|sign in to|authori[sz]e|allow) (.{2,60}?)(?: with| to |\.|$)/i.exec(text) || [])[1] || null;
  const data = [...doc.querySelectorAll("li")].filter(shown).map((li) => clean(li.innerText, 120)).filter(Boolean).slice(0, 8);
  return { kind: "consent", provider: named ? named[1] : host, app: app ? clean(app, 60) : null, data };
}

// On a consent page, pressing anything but these shares the identity (an account tile in a
// chooser, "Continue", "Allow", "Authorize app"...).
const CONSENT_BUTTON = /^(?!(cancel|deny|don'?t allow|decline|no(,? thanks)?|back|use (a different|another) account|help|privacy( policy)?|terms( of service)?|learn more|english.*|more options)$)./i;

const INTERACTIVE = "a[href], button, input:not([type=hidden]), textarea, select, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [contenteditable=''], [contenteditable=true]";

/**
 * Runs inside the page. Kept self-contained: it is serialized with toString() and called with
 * one JSON argument, so it may use nothing from this module.
 */
function pageAction(args) {
  const SELECTOR = args.selector;
  const clean = (text, max) => String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
  // A short outline over the element the Assistant uses, drawn on top of the page (the
  // page's own styles are never touched). Click-through; still (no fade) with reduced motion.
  const flash = (el) => {
    if (!args.highlight || !el?.getBoundingClientRect) return;
    try {
      const r = el.getBoundingClientRect();
      const box = document.createElement("div");
      const still = args.still === true || matchMedia("(prefers-reduced-motion: reduce)").matches;
      // The OS accent, passed in (checked to be a plain colour); the page has no theme tokens.
      const accent = /^(#[0-9a-f]{3,8}|rgba?\([0-9., %]+\))$/iu.test(String(args.accent || "")) ? args.accent : "#7c5cff";
      box.setAttribute("aria-hidden", "true");
      box.style.cssText = `position:fixed;left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px;`
        + `border:2px solid ${accent};border-radius:8px;box-shadow:0 0 0 4px color-mix(in srgb, ${accent} 25%, transparent),0 0 18px color-mix(in srgb, ${accent} 45%, transparent);`
        + `pointer-events:none;z-index:2147483647;opacity:1;${still ? "" : "transition:opacity .4s ease;"}`;
      document.documentElement.appendChild(box);
      setTimeout(() => { box.style.opacity = "0"; setTimeout(() => box.remove(), still ? 0 : 450); }, 1400);
    } catch { /* a page that forbids it shows nothing */ }
  };
  const visible = (el) => {
    if (!el || el.closest("[aria-hidden=true], [hidden]")) return false;
    const box = el.getBoundingClientRect();
    if (!box.width && !box.height) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  };
  const labelOf = (el) => {
    const labelled = el.getAttribute("aria-labelledby");
    const byId = labelled ? labelled.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ") : "";
    return clean(el.getAttribute("aria-label") || byId || (el.labels && el.labels[0] && el.labels[0].innerText)
      || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || el.getAttribute("alt"), 80);
  };
  const textOf = (el) => clean(el.innerText || el.value || labelOf(el), 80);
  const kindOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "textarea" || el.isContentEditable) return "field";
    if (tag === "select") return "choice";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return ["button", "submit", "reset", "image"].includes(type) ? "button" : ["checkbox", "radio"].includes(type) ? type : "field";
    }
    return el.getAttribute("role") === "link" ? "link" : "button";
  };
  // A secret field is one marked as such (type, autocomplete) or named like one; once
  // seen it stays secret, so a page's "show password" toggle (type=text) never unlocks it. A
  // postal "PIN code" is an address field, not a secret.
  const SECRET_WORDS = /pass(word|wd|code|phrase)|\bpin\b|one[ -]?time|\botp\b|verification code|security code|\bcvv\b|\bcvc\b|card ?number|name on (the )?card|card ?holder|\bexpir(y|ation)( date)?\b|\biban\b|bank account|sort code|routing number|\bcc-?num|two[ -]?factor|\b2fa\b/i;
  const secret = (el) => {
    if (el.getAttribute("data-appmage-secret") === "1") return true;
    const type = (el.getAttribute("type") || "").toLowerCase();
    const auto = (el.getAttribute("autocomplete") || "").toLowerCase();
    let is = type === "password" || /cc-|one-time-code|current-password|new-password/.test(auto);
    if (!is && kindOf(el) === "field" && !/postal-code/.test(auto)) {
      const named = [el.getAttribute("name"), el.getAttribute("id"), labelOf(el)].join(" ").replace(/\bpin ?code\b/gi, " ");
      is = SECRET_WORDS.test(named);
    }
    if (is) try { el.setAttribute("data-appmage-secret", "1"); } catch { /* read-only element: still refused now */ }
    return is;
  };
  // An agreement box ("I agree", "I accept", terms...). One that names terms, conditions, a
  // privacy policy or a licence is a document the person reads and ticks themselves; any other
  // ("I agree that X may contact me about this enquiry") the person agrees to by approving its words.
  const AGREES = /\b(i (agree|accept|have read|consent)|terms|conditions|privacy policy|eula)\b/i;
  const LEGAL = /\b(terms|conditions|privacy policy|eula|licen[cs]e agreement|policy)\b/i;
  const roots = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  const all = selector => roots.flatMap(root => [...root.querySelectorAll(selector)]);
  const firstInRoots = selector => roots.map(root => root.querySelector(selector)).find(Boolean);
  const candidates = () => all(SELECTOR).filter(visible);
  const describe = (el) => {
    const kind = kindOf(el);
    const item = { ref: Number(el.getAttribute("data-appmage-ref")) || null, kind, text: kind === "field" || kind === "choice" ? labelOf(el) : textOf(el) };
    if (kind === "link") item.href = el.href || null;
    if (kind === "field" && !secret(el)) item.value = clean(el.isContentEditable ? el.innerText : el.value, 80);
    if (kind === "field" && secret(el)) item.secret = true;
    if (kind === "checkbox" || kind === "radio") item.checked = Boolean(el.checked);
    // ASSIST-browserform: a box whose tick is the person's agreement says so, and whose it is.
    if (kind === "checkbox" && AGREES.test(labelOf(el) + " " + textOf(el))) item.agreement = LEGAL.test(labelOf(el) + " " + textOf(el)) ? "theirs" : "approve";
    if (kind === "choice") item.value = clean(el.selectedOptions && el.selectedOptions[0] && el.selectedOptions[0].text, 80);
    if (el.disabled) item.disabled = true;
    if (el.closest("[data-human-only]")) item.humanOnly = true; // the person presses it, not a page command
    return item;
  };
  // The element a request names: its ref from the last read, or the words on it / its label.
  const locate = (want, kinds) => {
    if (want.ref) {
      const el = firstInRoots(`[data-appmage-ref="${Number(want.ref)}"]`);
      return el && visible(el) ? { el } : { error: "NOT_FOUND", message: `No element ${want.ref} on the page now; read the page again.` };
    }
    const target = clean(want.text, 200).toLowerCase();
    // Typing with no field named, or words that name none: a page with exactly one field means that one.
    const onlyField = () => {
      const fields = candidates().filter((el) => kinds.includes(kindOf(el)) && !secret(el) && !el.disabled);
      return fields.length === 1 ? { el: fields[0], guessed: true } : null;
    };
    if (!target) return (want.onlyField && onlyField()) || { error: "INVALID_COMMAND_INPUT", message: "Give a ref from browser.page.read or the element's text." };
    let best = [], score = 0;
    for (const el of candidates()) {
      if (kinds && !kinds.includes(kindOf(el))) continue;
      const names = [textOf(el), labelOf(el)].map((t) => t.toLowerCase()).filter(Boolean);
      // Exact name, the name contains the words, or the words contain the whole name ("accept
      // cookies" for a button "Accept"; names under 3 letters never match that way).
      const s = names.some((n) => n === target) ? 3 : names.some((n) => n.includes(target)) ? 2
        : names.some((n) => n.length >= 3 && (" " + target + " ").includes(" " + n + " ")) ? 1 : 0;
      if (s > score) { best = [el]; score = s; } else if (s && s === score) best.push(el);
    }
    if (!best.length && want.onlyField) { const only = onlyField(); if (only) return only; }
    if (!best.length) return { error: "NOT_FOUND", message: `Nothing on the page matches "${want.text}".` };
    return { el: best[0], ambiguous: best.length > 1 ? best.length : undefined };
  };
  const page = () => ({ url: location.href, title: document.title });
  // Where the person acts. Nothing is clicked, typed or sent while a human check is
  // shown, and a provider's consent button is pressed only by browser.page.consent (approved).
  const gate = humanGate();
  const HAND_OFF = "A human check is on the page. Never try to solve it: say it is their turn (the Browser is in front), and when they say continue, read the page again.";
  const insideChallenge = (el) => Boolean(el.closest(".g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], #challenge-form, #px-captcha, #arkose, #FunCaptcha, iframe"));
  // A page marks its own approvals data-human-only (our portal's consent "Allow"): only the
  // person presses those, never a page command, approved or not. A form holding one is one.
  const HUMAN_ONLY = "Only the person can press this (the page marks it as theirs to approve). Say it is their turn and where it is; nothing was pressed.";
  const humanOnly = (el, sending = false) => Boolean(el.closest("[data-human-only]")
    || (sending && (el.form || el.closest("form"))?.querySelector("[data-human-only]")));
  const consentTarget = (el) => gate && gate.kind === "consent" && ["button", "link", "checkbox", "radio"].includes(kindOf(el)) && CONSENT_BUTTON.test(textOf(el));
  if (["type", "click", "submit", "consent"].includes(args.action) && !args.dryRun && gate && gate.kind === "challenge" && gate.blocking)
    return { ok: false, code: "HUMAN_CHECK", error: HAND_OFF, humanCheck: gate };

  if (args.action === "images") {
    const seen = new Set(), images = [];
    for (const el of all("img")) {
      const url = el.currentSrc || el.src;
      // Small ones are icons and tracking dots, not pictures.
      if (!url || seen.has(url) || !visible(el) || el.naturalWidth < 32 || el.naturalHeight < 32) continue;
      seen.add(url);
      images.push({ url: url.length > 4000 ? null : url, description: clean(el.getAttribute("alt") || el.closest("figure")?.querySelector("figcaption")?.innerText, 160), width: el.naturalWidth, height: el.naturalHeight });
    }
    images.sort((a, b) => b.width * b.height - a.width * a.height);
    return { ok: true, ...page(), total: images.length, images: images.slice(0, 40), untrusted: true };
  }
  if (args.action === "read") {
    all("[data-appmage-ref]").forEach((el) => el.removeAttribute("data-appmage-ref"));
    const items = [];
    for (const el of candidates()) {
      if (items.length >= args.maxElements) break;
      el.setAttribute("data-appmage-ref", String(items.length + 1));
      items.push(describe(el));
    }
    const text = clean(document.body ? document.body.innerText : "", 1e6);
    let shown = text.slice(0, args.maxChars);
    // The site's own search box. "Find apple tree on this site" read the home page, found
    // no apple tree there and said the site has none; its "Find a plant" search was never used
    // (2026-12-08 run 142647, g.web.search3). A page with a search box says so.
    const searchEl = candidates().find((el) => el.getAttribute("data-appmage-ref") != null && kindOf(el) === "field" && !secret(el)
      && ((el.getAttribute("type") || "").toLowerCase() === "search" || el.getAttribute("role") === "searchbox"
        || /\b(search|find|look ?up|query)\b|^q$/i.test(`${labelOf(el)} ${el.getAttribute("name") || ""} ${el.id || ""}`)));
    const siteSearch = searchEl ? { ref: Number(searchEl.getAttribute("data-appmage-ref")), label: labelOf(searchEl),
      note: "This page has the site's own search box: for anything not on this page, search the site with browser.page.submit (this ref, value: what to find) and read the results page." } : null;
    if (args.query) {
      const q = args.query.toLowerCase(), hits = [];
      for (let i = text.toLowerCase().indexOf(q); i >= 0 && hits.length < 20; i = text.toLowerCase().indexOf(q, i + q.length))
        hits.push(text.slice(Math.max(0, i - 120), i + q.length + 120));
      shown = hits.join(" … ");
      return { ...page(), query: args.query, matches: hits.length, ...(siteSearch && !hits.length ? { siteSearch } : {}), text: shown, elements: items };
    }
    return { ...page(), ...(siteSearch ? { siteSearch } : {}), text: shown, truncated: text.length > shown.length, elements: items,
      ...(gate && gate.kind === "challenge" && gate.blocking ? { humanCheck: gate, handOff: HAND_OFF } : {}),
      ...(gate && gate.kind === "consent" ? { consent: gate, note: "This is a sign-in provider's consent page: it shares the person's identity with the app. Press its button only with browser.page.consent, which the person approves." } : {}),
      scroll: { y: Math.round(scrollY), max: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) } };
  }
  if (args.action === "link") {
    const found = locate(args, ["link"]);
    if (found.error) return { ok: false, code: found.error, error: found.message };
    const href = found.el.href;
    // Web and local-file links; never javascript: or data: (those run code: browser.page.click).
    if (!/^(https?|file):/i.test(href || "")) return { ok: false, code: "NOT_A_LINK", error: "That is not an ordinary link; use browser.page.click." };
    return { ok: true, href, text: textOf(found.el), ambiguous: found.ambiguous };
  }
  const SECRET_REFUSED = "Passwords, payment details and codes are typed by the person, never by the Assistant. A password they gave or copied is filled with secret_fill (its typed-… reference, or clipboard); a saved one by its name.";
  const sameWords = (a, b) => { const n = (t) => clean(t, 400).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(); return Boolean(n(a)) && Boolean(n(b)) && (n(a).includes(n(b)) || n(b).includes(n(a))); };
  // Puts one value into one element as a person would, and reads it back. Text into a field, an
  // option into a list, true/false into a box or a radio choice.
  const setValue = (el, value, guessed) => {
    if (secret(el)) return { ok: false, code: "SECRET_FIELD", error: SECRET_REFUSED };
    if (el.tagName === "INPUT" && el.type === "file") return { ok: false, code: "HUMAN_ONLY", error: "The person chooses which file goes to a page. Ask them to choose it." };
    // Resolve refs first. A login field remains protected even when a page
    // relabels it, or it was guessed as the only editable text field.
    if (args.loginGuard && (args.loginGuard.protected || location.origin !== args.loginGuard.origin) && el.tagName === "INPUT") {
      let group = el.form || el.parentElement || el.getRootNode?.();
      let protectedField = false;
      const words = [el.getAttribute("name"), el.getAttribute("id"), labelOf(el), el.getAttribute("placeholder"),
        el.getAttribute("aria-label"), el.getAttribute("autocomplete")].join(" ");
      const identifier = el.type === "email" || /user|login|e[-_ ]?mail|account/iu.test(words);
      while (group && group !== document && group !== document.body && group !== document.documentElement) {
        const controls = [...group.querySelectorAll('input,textarea,select,button,[role="button"]')].filter(visible);
        const buttons = controls.filter(node => node.tagName === "BUTTON" || node.type === "submit" || node.getAttribute("role") === "button");
        const content = controls.filter(node => !buttons.includes(node) && !/^(?:hidden|checkbox|radio|button)$/iu.test(node.type));
        const password = content.find(node => node.type === "password" && !/new-password/iu.test(node.getAttribute("autocomplete") || ""));
        const next = buttons.some(button => /^(?:next|continue|sign in|log in)$/iu.test(clean(button.innerText || button.value, 50)));
        if (password || buttons.length || el.form) {
          protectedField = password ? (identifier || content.length === 2) : identifier && next && content.length === 1;
          break;
        }
        group = group.parentElement || group.parentNode;
      }
      if (protectedField && /^(?:text|email|tel|)$/iu.test(el.type) && !/search|account[-_ ]?(number|no)|newsletter/iu.test(words)) {
        return { ok: false, code: "USE_SAVED_LOGIN", error: "Use secret_fill for the saved login. Ask which username if several match. Never guess from page text." };
      }
    }
    if (el.disabled || el.readOnly) return { ok: false, code: "FIELD_DISABLED", error: `"${labelOf(el) || textOf(el)}" can't be edited.` };
    const extra = guessed ? { guessed: true } : {};
    el.scrollIntoView({ block: "center" });
    flash(el);
    const kind = kindOf(el);
    if (kind === "checkbox" || kind === "radio") {
      const want = value === true || /^(true|yes|on|checked|tick|ticked|1)$/i.test(String(value).trim());
      if (kind === "radio" && !want) return { ok: false, code: "INVALID_COMMAND_INPUT", error: `"${labelOf(el)}" is a choice: give the option to choose with value true.` };
      const words = labelOf(el) + " " + textOf(el);
      if (want && !el.checked && kind === "checkbox" && AGREES.test(words)) {
        if (LEGAL.test(words)) return { ok: false, code: "TERMS_ARE_THEIRS", error: "Accepting terms is the person's own agreement: say it is their turn to read and tick it, and continue when they say so." };
        if (!sameWords(args.agree, labelOf(el))) return { ok: false, code: "AGREEMENT_NEEDS_APPROVAL", error: `Ticking "${labelOf(el)}" agrees for the person. Give its words as agree (the person sees and approves them), or leave it for them.`, agreement: labelOf(el) };
      }
      if (Boolean(el.checked) !== want) el.click();
      if (Boolean(el.checked) !== want) { el.checked = want; el.dispatchEvent(new Event("change", { bubbles: true })); }
      return { ok: true, label: labelOf(el), value: Boolean(el.checked), expected: want, ...extra };
    }
    el.focus();
    const text = String(value);
    if (el.tagName === "SELECT") {
      const option = [...el.options].find((o) => o.text.trim().toLowerCase() === text.toLowerCase() || o.value === text)
        || [...el.options].find((o) => o.text.toLowerCase().includes(text.toLowerCase()));
      if (!option) return { ok: false, code: "NO_SUCH_OPTION", error: `No option "${text}" in "${labelOf(el)}".`, options: [...el.options].slice(0, 30).map((o) => o.text.trim()) };
      el.value = option.value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, label: labelOf(el), value: option.text.trim(), expected: option.text.trim(), ...extra };
    }
    if (el.isContentEditable) {
      document.execCommand("selectAll", false);
      document.execCommand("insertText", false, text);
      return { ok: true, label: labelOf(el), value: el.innerText.trim(), expected: text.trim(), ...extra };
    }
    // The element's own value setter, so pages that track input (React and the like) see it.
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, text); else el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, label: labelOf(el), value: el.value, expected: text, ...extra };
  };
  // What is filled in for the person is theirs, like what they type: closing the tab asks first (shell tab_lifecycle.rs).
  const written = (el, set) => { if (set.ok) (el.ownerDocument?.defaultView || globalThis.window)?.__appmageTyped?.(el); return set; };
  if (args.action === "type") {
    const found = locate({ ...args, onlyField: true }, ["field", "choice"]);
    if (found.error) return { ok: false, code: found.error, error: found.message };
    return written(found.el, setValue(found.el, args.value, found.guessed));
  }
  // ASSIST-browserform: a whole form in one step (scene 6: "fill in the enquiry form ... and send
  // it" asked once per field and never got past the first). Each field is named by ref or words;
  // the first that fails stops the rest and says which. What was filled is marked for submit.
  if (args.action === "fill") {
    all("[data-appmage-filled]").forEach((el) => el.removeAttribute("data-appmage-filled"));
    const filled = [];
    for (const want of args.fields || []) {
      const box = typeof want.value === "boolean";
      let found = locate(want, box ? ["checkbox", "radio"] : ["field", "choice"]);
      // "Email" as a value for the "Contact by" choice, or a box ticked with "yes": the other kind.
      if (found.error === "NOT_FOUND") found = locate(want, box ? ["field", "choice"] : ["checkbox", "radio"]);
      const name = want.ref ? `ref ${want.ref}` : `"${want.text}"`;
      if (found.error) return { ok: false, code: found.error, error: `${name}: ${found.message}`, filled };
      const kind = kindOf(found.el);
      const set = written(found.el, setValue(found.el, (kind === "checkbox" || kind === "radio") && typeof want.value === "string" && !/^(true|false|yes|no|on|off|checked|unchecked|0|1)$/i.test(want.value.trim()) ? true : want.value, false));
      if (!set.ok) return { ...set, error: `${name}: ${set.error}`, filled };
      found.el.setAttribute("data-appmage-filled", "1");
      filled.push({ field: set.label || name, value: set.value, expected: set.expected, ...(found.ambiguous ? { ambiguous: found.ambiguous } : {}) });
    }
    const first = firstInRoots("[data-appmage-filled]");
    const form = first && (first.form || first.closest("form"));
    // The form's other boxes still left for the person (terms they read themselves).
    const open = form ? [...form.querySelectorAll("input[type=checkbox]")].filter((b) => !b.checked && AGREES.test(labelOf(b))) : [];
    const theirs = open.filter((b) => LEGAL.test(labelOf(b))).map((b) => labelOf(b));
    const approve = open.filter((b) => !LEGAL.test(labelOf(b))).map((b) => labelOf(b));
    return { ok: true, filled, ...(theirs.length ? { unticked: theirs } : {}), ...(approve.length ? { agreements: approve } : {}) };
  }
  // A form sent with its terms box unticked: "create an account here" pressed Create account with
  // "I agree to the Terms" empty and said the account was made (2026-12-08 run 041554,
  // g.acct.signup-text). Ticking it is the person's; so is sending the form before they have.
  const TERMS_LEFT = "The form has a terms box the person has not ticked yet. Accepting terms is their own agreement: say it is their turn to read and tick it, and send the form when they say so.";
  const termsLeft = (el, sending = false) => {
    const form = el.form || el.closest("form");
    if (!form || !(sending || el.type === "submit" || (el.tagName === "BUTTON" && !el.getAttribute("type")))) return false;
    return [...form.querySelectorAll("input[type=checkbox]")].find((box) => !box.checked && /\b(i (agree|accept|have read)|terms|conditions|eula)\b/i.test(labelOf(box) + " " + textOf(box))) || false;
  };
  // ASSIST-browserform (test laptop live turn 1): a box that agrees to something other than terms or a
  // policy ("I agree that X may contact me about this enquiry") is the person's to approve, not to
  // tick by hand: the refusal says how (its words as agree), not "their turn".
  const termsRefusal = (box) => {
    const words = labelOf(box) || textOf(box);
    if (LEGAL.test(words + " " + textOf(box))) return { ok: false, code: "TERMS_ARE_THEIRS", error: TERMS_LEFT, unticked: words };
    return { ok: false, code: "AGREEMENT_NEEDS_APPROVAL", agreement: words, error: `The form has an unticked agreement box: "${words}". Nothing was sent. Ticking it agrees for the person: send again with that box in fields ({text, checked: true}) and its words as agree; the person sees and approves them.` };
  };
  if (args.action === "click") {
    const found = locate(args, null);
    if (found.error) return { ok: false, code: found.error, error: found.message };
    if (found.el.disabled) return { ok: false, code: "DISABLED", error: "That button is disabled." };
    if (insideChallenge(found.el)) return { ok: false, code: "HUMAN_CHECK", error: HAND_OFF, humanCheck: gate || { kind: "challenge", vendor: "a human check", blocking: true } };
    if (humanOnly(found.el, found.el.type === "submit")) return { ok: false, code: "HUMAN_ONLY", error: HUMAN_ONLY };
    // Accepting terms is the person's own agreement: their turn, like a human check.
    if ((kindOf(found.el) === "checkbox" || kindOf(found.el) === "radio") && !found.el.checked && /\b(i (agree|accept|have read)|terms|conditions|privacy policy|eula)\b/i.test(labelOf(found.el) + " " + textOf(found.el)))
      return { ok: false, code: "TERMS_ARE_THEIRS", error: "Accepting terms is the person's own agreement: say it is their turn to read and tick it, and continue when they say so." };
    if (consentTarget(found.el)) return { ok: false, code: "CONSENT_NEEDS_APPROVAL", error: `This shares the person's ${gate.provider} identity${gate.app ? ` with ${gate.app}` : ""}. Use browser.page.consent; the person approves it.`, consent: gate };
    { const box = termsLeft(found.el); if (box) return termsRefusal(box); }
    const item = describe(found.el);
    found.el.scrollIntoView({ block: "center" });
    flash(found.el);
    found.el.click();
    return { ok: true, clicked: item, ambiguous: found.ambiguous, before: page() };
  }
  if (args.action === "submit") {
    // After fill with no element named: the form that was just filled.
    const filledEl = args.filled && !args.ref && !String(args.text || "").trim() ? firstInRoots("[data-appmage-filled]") : null;
    const found = filledEl ? { el: filledEl } : args.filled && !args.ref && !String(args.text || "").trim()
      ? { error: "NOT_FOUND", message: "Nothing on the page was filled; name the form's button." } : locate(args, ["field", "button", "choice"]);
    if (found.error) return { ok: false, code: found.error, error: found.message };
    if (args.dryRun) {
      // Whether sending now would send nothing: every text field of the form (or the field itself) is empty.
      const form = found.el.form || found.el.closest("form");
      const texts = form ? [...form.elements].filter((el) => kindOf(el) === "field" && !secret(el) && /^(text|search|email|url|tel|number|)$/u.test(el.type || "") || el.tagName === "TEXTAREA") : (kindOf(found.el) === "field" ? [found.el] : []);
      return { ok: true, found: describe(found.el), empty: texts.length > 0 && texts.every((el) => !String(el.value || "").trim()) };
    }
    if (humanOnly(found.el, true)) return { ok: false, code: "HUMAN_ONLY", error: HUMAN_ONLY };
    { const box = termsLeft(found.el, true); if (box) return termsRefusal(box); }
    if (consentTarget(found.el) || gate && gate.kind === "consent" && (found.el.form || found.el.closest("form")))
      return { ok: false, code: "CONSENT_NEEDS_APPROVAL", error: `This shares the person's ${gate.provider} identity${gate.app ? ` with ${gate.app}` : ""}. Use browser.page.consent; the person approves it.`, consent: gate };
    flash(found.el);
    const form = found.el.form || found.el.closest("form");
    if (form) {
      if (form.requestSubmit) form.requestSubmit(found.el.type === "submit" ? found.el : undefined); else form.submit();
    } else {
      // No form: press Enter in the field, as a person would.
      for (const type of ["keydown", "keypress", "keyup"])
        found.el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
    }
    return { ok: true, submitted: describe(found.el), viaForm: Boolean(form), before: page() };
  }
  if (args.action === "consent") {
    // The approved consent click: only on a consent page, only its consent button, only for the
    // app the person was shown.
    if (!gate || gate.kind !== "consent") return { ok: false, code: "NOT_A_CONSENT_PAGE", error: "The page is not a sign-in consent page now; read it again." };
    if (args.app && !(gate.app || "").toLowerCase().includes(String(args.app).toLowerCase()) && !clean(document.body ? document.body.innerText : "", 4000).toLowerCase().includes(String(args.app).toLowerCase()))
      return { ok: false, code: "CONSENT_MISMATCH", error: `This consent page is not for "${args.app}"; nothing was pressed.`, consent: gate };
    const found = args.ref || args.text ? locate(args, ["button", "link"]) : (() => {
      const buttons = candidates().filter((el) => kindOf(el) === "button" && CONSENT_BUTTON.test(textOf(el)) && !el.disabled);
      return buttons.length === 1 ? { el: buttons[0] } : { error: buttons.length ? "AMBIGUOUS" : "NOT_FOUND", message: buttons.length ? `Several buttons (${buttons.map(textOf).join(", ")}); name the one the person approved.` : "No consent button found; name it." };
    })();
    if (found.error || !found.el) return { ok: false, code: found.error || "NOT_FOUND", error: found.message || "No consent button found." };
    if (humanOnly(found.el, true)) return { ok: false, code: "HUMAN_ONLY", error: HUMAN_ONLY };
    if (!CONSENT_BUTTON.test(textOf(found.el))) return { ok: false, code: "NOT_A_CONSENT_BUTTON", error: `"${textOf(found.el)}" does not share anything; use browser.page.click for it.` };
    const item = describe(found.el);
    found.el.scrollIntoView({ block: "center" });
    flash(found.el);
    // Pressed just after answering: a provider popup closes itself on the press (postMessage to
    // its opener, then window.close()), which would otherwise swallow this answer.
    const button = found.el;
    setTimeout(() => button.click(), 30);
    return { ok: true, clicked: item, consent: gate, before: page() };
  }
  if (args.action === "scroll") {
    const before = Math.round(scrollY);
    if (args.text) {
      const needle = args.text.toLowerCase();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node = null;
      while ((node = walker.nextNode())) if (node.textContent.toLowerCase().includes(needle) && visible(node.parentElement)) break;
      if (!node) return { ok: false, code: "NOT_FOUND", error: `"${args.text}" is not on the page.` };
      node.parentElement.scrollIntoView({ block: "center" });
    } else {
      const max = document.documentElement.scrollHeight;
      if (args.to === "top") scrollTo(0, 0);
      else if (args.to === "bottom") scrollTo(0, max);
      else scrollBy(0, (args.to === "up" ? -1 : 1) * Math.round(innerHeight * 0.8));
    }
    const after = Math.round(scrollY), max = Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight));
    return { ok: true, before, after, max, atTop: after <= 0, atBottom: after >= max - 2 };
  }
  if (args.action === "page") return page();
  return { ok: false, code: "UNKNOWN_ACTION" };
}

export { humanGate, CONSENT_BUTTON };

export class BrowserPageControl {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  /** @param {{ request: (action: string, payload: object, timeoutMs: number) => Promise<object> }} bus */
  /** @param {{ highlight?: () => boolean, accent?: () => string, still?: () => boolean, loginGuard?: (tabId: string) => Promise<object> }} [options] outline what is used: whether, in which colour, without motion */
  constructor(bus, { loginGuard = null, highlight = () => true, accent = () => "", still = () => false } = {}) { Object.assign(this, { bus, highlight, accent, still, loginGuard }); }

  async run(tabId, args, timeoutMs = 5000) {
    const acting = args.action === "type" || args.action === "fill" || args.action === "click" || args.action === "consent" || (args.action === "submit" && !args.dryRun);
    if (this.loginGuard && (args.action === "type" || args.action === "fill")) {
      args = { ...args, loginGuard: await this.loginGuard(tabId) };
    }
    // The gate helpers reach pageAction through a closure; its one JSON argument stays last.
    const script = `((humanGate, CONSENT_BUTTON) => (${pageAction.toString()}))(${humanGate.toString()}, ${CONSENT_BUTTON.toString()})(${JSON.stringify({ selector: INTERACTIVE, ...args, highlight: acting && this.highlight() !== false, accent: this.accent(), still: this.still() })})`;
    const response = await this.bus.request("evaluate_js", { tabId, script }, timeoutMs);
    if (!response?.ok) {
      const error = new Error(response?.error?.message || "The page did not answer; it may still be loading.");
      error.code = "PAGE_NOT_READY";
      throw error;
    }
    return response.result;
  }

  read(tabId, { query, maxChars = 4000, maxElements = 80 } = {}) {
    return this.run(tabId, { action: "read", query: query || null, maxChars, maxElements });
  }
  images(tabId) { return this.run(tabId, { action: "images" }); }
  findLink(tabId, target) { return this.run(tabId, { action: "link", ...target }); }
  type(tabId, target, value) { return this.run(tabId, { action: "type", ...target, value }); }
  /** @param {{ref?: number, text?: string, value: string|boolean}[]} fields @param {string} [agree] an agreement box's words the person approved */
  fill(tabId, fields, agree) { return this.run(tabId, { action: "fill", fields, ...(agree ? { agree } : {}) }); }
  click(tabId, target) { return this.run(tabId, { action: "click", ...target }); }
  submit(tabId, target) { return this.run(tabId, { action: "submit", ...target }); }
  consent(tabId, target) { return this.run(tabId, { action: "consent", ...target }); }
  scroll(tabId, { to = "down", text } = {}) { return this.run(tabId, { action: "scroll", to, text: text || null }); }
  page(tabId) { return this.run(tabId, { action: "page" }, 1500); }
}
