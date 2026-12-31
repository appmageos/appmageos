// Builds the sign-in page as a static HTML document from OsLoginShell.js itself: its markup template, its
// styles and the platform theme tokens, with the worst-case content showing (the longest error line and the
// recovery-key link). No server and no component runtime: only the layout is under test.
// Used by sign-in-height.test.js (static) and measure.mjs (a real WebKit renders it).
import { readFile } from "node:fs/promises";
import { HIDE_WEBKIT_CAPS_LOCK_SIGN } from "../../../src/client/OneCapsLockSign.js";

const HERE = new URL("./", import.meta.url);
const SHELL = new URL("../../../src/client/components/login/OsLoginShell.js", HERE);
const THEMES = new URL("../../../../system-ui-server/src/client/assets/themes.css", HERE);
const I18N = new URL("../../../../system-ui-server/src/client/i18n/", HERE);

// The longest sign-in failure (LoginOutcome.js, loginFailureText) is the worst case for the error line.
export const LONGEST_ERROR = "Your password was accepted, but the desktop could not start. Try again, or restart the computer.";

export async function shellParts(source) {
  source ??= await readFile(SHELL, "utf8");
  const start = source.indexOf("root.innerHTML = `");
  const end = source.indexOf("`;", start);
  if (start < 0 || end < 0) throw new Error("sign-in markup template not found in OsLoginShell.js");
  const markup = source.slice(start + "root.innerHTML = ".length, end + 1);
  const s0 = source.indexOf("OsLoginShell.styles = `");
  const s1 = source.indexOf("`;", s0);
  if (s0 < 0 || s1 < 0) throw new Error("OsLoginShell.styles not found");
  const styles = source.slice(s0 + "OsLoginShell.styles = `".length, s1)
    .replace("${HIDE_WEBKIT_CAPS_LOCK_SIGN}", HIDE_WEBKIT_CAPS_LOCK_SIGN);
  return { markup, styles };
}

export async function buildPage({ lang = "en", theme = "dark", source } = {}) {
  const { markup, styles } = await shellParts(source);
  const dict = lang === "en" ? {} : JSON.parse(await readFile(new URL(`${lang}.json`, I18N), "utf8"));
  const t = (key) => dict[key] || key;
  const escapeHtml = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const self = { t, escapeHtml };
  const html = new Function("currentLang", "initialAvatar", "initialDisplayName", "initialSelectedName", "initialUsername",
    `return ${markup};`).call(self, lang, "A", "Alexandra Example", "Alexandra Example", "alex");
  const themes = await readFile(THEMES, "utf8");
  const dir = lang === "ar" ? "rtl" : "ltr";
  return `<!DOCTYPE html><html lang="${lang}" dir="${dir}" data-bs-theme="${theme}"><head><meta charset="utf-8">
<style>${themes}</style><style>html,body{margin:0;padding:0;background:#223}</style><style>${styles}</style></head>
<body><section class="os-login-shell">${html}</section>
<script>
  document.querySelector(".os-login-message").className = "os-login-message error";
  document.querySelector(".os-login-message").textContent = ${JSON.stringify(t(LONGEST_ERROR))};
  document.querySelector("#login-forgot-btn").classList.remove("hidden");
</script></body></html>`;
}
