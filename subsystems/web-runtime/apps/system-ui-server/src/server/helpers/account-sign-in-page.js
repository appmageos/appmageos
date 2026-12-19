// The page the browser shows at the end of an AppMage Account sign-in (the RFC 8252 loopback
// address, http://127.0.0.1:<port>/oauth/done; AppMageAccountService.onCallback).
//
// The old page was bare, English only, and always said "go back to Settings",
// also when the person started from the installer. This one is branded, follows the system's
// light or dark preference, is in the session's language (the shared OS dictionaries, through
// serverText), and names the place the sign-in started from: the installer, Settings, the
// Assistant, or the first login's "Sign back in" offer.
//
// It never shows anything from the address (code, state, error_description): every text is one
// of the fixed sentences below. Why a refusal happened is shown where the person started
// (AppMageAccountService.lastResult), not here.
import { actorFrom, currentActor } from "./agent-actor.js";

/** Where a sign-in started, from the RPC caller: the Assistant, the installer or Settings. */
const ORIGIN_APPS = Object.freeze({ "org.appmage.Installer": "installer", "org.appmage.Settings": "settings" });
export const SIGN_IN_ORIGINS = Object.freeze(["installer", "settings", "assistant", "first-login"]);

/** The window brought back to the front after the sign-in: the app the person started from. */
export const ORIGIN_WINDOW_APP = Object.freeze({ installer: "org.appmage.Installer", settings: "org.appmage.Settings" });

/**
 * The origin of a sign-in started by an RPC: "assistant" for the Assistant's tools (also its
 * sandboxed os-cfg), "installer"/"settings" from the calling app's authenticated identity, else
 * null (a developer's os-cfg, another caller): the page then names no place.
 */
export function signInOrigin(context, actor = currentActor()) {
  if (actor || actorFrom(context?.actor)) return "assistant";
  return ORIGIN_APPS[String(context?.identity?.appId || "")] || null;
}

export const normalOrigin = (origin) => (SIGN_IN_ORIGINS.includes(origin) ? origin : null);

// Every sentence is a whole key in the OS dictionaries (system-ui-server/src/client/i18n/*.json),
// each passed to t() as a literal, so the translation check sees every one.
const NEXT = {
  installer: (t) => t("Go back to the installer to carry on."),
  settings: (t) => t("Go back to Settings to carry on."),
  assistant: (t) => t("Go back to the Assistant to carry on."),
  other: (t) => t("You can carry on where you left off."),
};
const RETRY = {
  installer: (t) => t("Go back to the installer to try again, or carry on without an account."),
  settings: (t) => t("Go back to Settings › Online Accounts to try again."),
  assistant: (t) => t("Ask the Assistant to sign you in again."),
  other: (t) => t("To try again, open Settings › Online Accounts."),
};

/**
 * What the page says. kind: "signed-in" | "denied" | "refused" | "failed" | "expired" |
 * "other-account" | "finished" | "not-found". machine (signed-in only): "joined" | "not-joined" | null.
 */
export function signInPageText(kind, { origin = null, machine = null, t = (k) => k } = {}) {
  const at = normalOrigin(origin) && normalOrigin(origin) !== "first-login" ? origin : "other";
  switch (kind) {
    case "signed-in": return {
      tone: "ok", title: t("You're signed in"),
      lines: [t("Your AppMage Account is ready to use on this computer."),
        ...(machine === "joined" ? [t("This computer is now joined to your account.")] : []),
        ...(machine === "not-joined" ? [t("This computer was not joined to your account. Settings › Online Accounts shows why.")] : []),
        NEXT[at](t), t("You can close this tab.")],
    };
    case "denied": return { tone: "info", title: t("Not signed in"), lines: [t("You chose not to allow AppMageOS. Nothing was changed."), RETRY[at](t), t("You can close this tab.")] };
    case "refused": return { tone: "warn", title: t("Not signed in"), lines: [t("Your AppMage Account did not allow this sign-in. Nothing was changed."), RETRY[at](t), t("You can close this tab.")] };
    case "expired": return { tone: "warn", title: t("This sign-in has ended"), lines: [t("It waited too long, or a newer sign-in replaced it. Nothing was changed."), RETRY[at](t), t("You can close this tab.")] };
    case "other-account": return { tone: "warn", title: t("Not signed in"), lines: [t("This login is already linked to another AppMage Account. Unlink it in Settings › Online Accounts first to use a different one."), t("You can close this tab.")] };
    case "finished": return { tone: "info", title: t("This sign-in is already complete"), lines: [t("You can close this tab.")] };
    case "not-found": return { tone: "info", title: t("Page not found"), lines: [t("This address is only used while signing in to your AppMage Account."), t("You can close this tab.")] };
    default: return { tone: "warn", title: t("Not signed in"), lines: [t("The sign-in didn't finish. Nothing was changed."), RETRY[at](t), t("You can close this tab.")] };
  }
}

// Text and double-quoted attributes only: &, <, > and " are enough.
const escapeHtml = (value) => String(value).replace(/[&<>"]/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const RTL = new Set(["ar", "he", "fa", "ur"]);
const ICON = {
  ok: '<path d="M20 6 9 17l-5-5" />',
  info: '<circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" />',
  warn: '<path d="M12 3 2 21h20L12 3z" /><path d="M12 10v4M12 17h.01" />',
};

// Self-contained: the loopback server serves nothing else but the logo (LOGO_PATH), and the
// page's Content-Security-Policy allows nothing else.
export const LOGO_PATH = "/oauth/logo.png";
export const PAGE_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The whole page. `t` is serverText()'s translator (t.language is the session's language).
 * closeTab: ask the browser to close the tab after a moment (WebKit only allows it for a tab a
 * script opened, so for the usual OS-opened tab it does nothing and the text still says so).
 */
export function signInPage(kind, { t = (k) => k, origin = null, machine = null, closeTab = false } = {}) {
  const text = signInPageText(kind, { origin, machine, t });
  const language = /^[a-z]{2}$/u.test(String(t.language || "")) ? t.language : "en";
  const dir = RTL.has(language) ? "rtl" : "ltr";
  const title = escapeHtml(text.title);
  const lines = text.lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("");
  const close = closeTab ? "<script>setTimeout(function(){try{window.close()}catch(e){}},2500)</script>" : "";
  return `<!doctype html><html lang="${language}" dir="${dir}"><head><meta charset="utf-8">`
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">'
    + `<meta name="referrer" content="no-referrer"><title>${title} · ${escapeHtml(t("AppMage Account"))}</title><style>${STYLE}</style></head>`
    + `<body><main class="card tone-${text.tone}" role="main"><img class="logo" src="${LOGO_PATH}" alt="AppMageOS" width="186" height="66">`
    + `<div class="badge" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${ICON[text.tone]}</svg></div>`
    + `<h1>${title}</h1>${lines}</main>${close}</body></html>`;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f4f2fb;--card:#fff;--text:#1d1a2b;--muted:#5d5873;--line:#e3dff2;--accent:#7c5cff;--ok:#1f9d6b;--warn:#c27a12;--info:#4a7bd8}
@media (prefers-color-scheme:dark){:root{--bg:#0f0d18;--card:#191626;--text:#eeeaf9;--muted:#a7a1bd;--line:#2c2740;--accent:#a68bff;--ok:#3ccf91;--warn:#f0b24a;--info:#7ea6f2}}
*{box-sizing:border-box}
html,body{margin:0;min-block-size:100%}
body{min-block-size:100vh;display:grid;place-items:center;padding:clamp(1rem,4vw,3rem);background:radial-gradient(60rem 30rem at 50% -10%,color-mix(in srgb,var(--accent) 18%,transparent),transparent),var(--bg);color:var(--text);font:400 1rem/1.55 "Inter","Noto Sans","Noto Sans Arabic","Noto Sans Devanagari","Noto Sans Tamil",system-ui,sans-serif}
.card{inline-size:min(32rem,100%);background:var(--card);border:1px solid var(--line);border-radius:20px;padding:clamp(1.5rem,5vw,2.5rem);box-shadow:0 20px 60px -30px rgba(40,20,90,.45);text-align:start;animation:rise .35s ease-out}
.logo{display:block;inline-size:9.5rem;block-size:auto;margin-block-end:1.75rem}
.badge{inline-size:2.75rem;block-size:2.75rem;border-radius:50%;display:grid;place-items:center;margin-block-end:1rem;color:var(--tone);background:color-mix(in srgb,var(--tone) 14%,transparent)}
.badge svg{inline-size:1.5rem;block-size:1.5rem}
.tone-ok{--tone:var(--ok)}.tone-warn{--tone:var(--warn)}.tone-info{--tone:var(--info)}
h1{font-size:clamp(1.3rem,3.5vw,1.6rem);line-height:1.25;margin:0 0 .75rem;font-weight:650}
p{margin:.5rem 0 0;color:var(--muted)}
p:first-of-type{color:var(--text)}
@keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.card{animation:none}}
`;
