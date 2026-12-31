#!/usr/bin/env node
// Who may show the system origin, what an address may say, and what a route may return (AGENTS.md
// "Tabs and web apps never show the system origin" and "A route that returns a file declares it";
// app-spec.md "Launch addresses and launch tickets"). Fails the build, `just sync` and the full
// tests on:
//   shell    the session token added to a view that is not one of ours, a new WebView nobody listed,
//            a Browser tab opened past its address policy; a channel into the shell that a page's own
//            script world holds, or an action of the `desktop` channel nobody decided the senders of;
//            a view that is not kept on its own pages; a value written into a page or a script as it is;
//            an address or a secret in the log;
//            a WebKit setting outside view_profile.rs, or a view without a named profile;
//   clients  a page that reads anything but a display parameter (LaunchParameters.js) from its address,
//            or acts on the address's fragment; a program of the image that puts anything else in one;
//   routes   a file route without a record of who may call it and who controls its bytes, or one that
//            calls its bytes the system's own outside the listed files; a path the gateway answers
//            itself that nobody listed; an HTTP listener that answers under any name; a network listener, in any
//            language, that is not listed with how it decides whom it answers;
//   audience an event sent or accepted without a declared audience, a method opened to the login
//            screen that is not listed here (user-session-server/src/shared/audience.js);
//   opens    the gateway opening a file that is not the system's;
//   password a stored password hash read anywhere but where accounts are made: PAM checks passwords;
//   names    an app's dialog, file window, question or notification that does not carry the app's name, or carries
//            the system's;
//   sync     a command that opens files which `just sync` does not deploy.
// Run: node scripts/check-shell-bridge.mjs
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtime = "subsystems/web-runtime";

/** Views that show the system origin and nothing else: only they are given the session (session_cookie.rs). */
export const TOKEN_FILES = Object.freeze(["overlay.rs", "lock.rs", "desktop.rs", "supervisor.rs", "login.rs", "browser_process.rs"]);
/** Every place a WebView is made, with how many. A new one is added here once its address policy is known. */
export const WEBVIEWS = Object.freeze({
  "web_app.rs": 1, "browser.rs": 1, "overlay.rs": 1, "spare_view.rs": 1, "lock.rs": 1, "bridge.rs": 1, "external_app.rs": 1,
  "desktop.rs": 2, "supervisor.rs": 1, "login.rs": 1, "browser_process.rs": 1,
});
/** What keeps each view on its own pages (bridge_policy.rs), for the files that do not lock every view themselves. */
export const KEPT_BY = Object.freeze({
  "browser.rs": "a tab: tab_answer", "external_app.rs": "the pool: lock_to_scope in web_app.rs and desktop.rs", "web_app.rs": "a web app: lock_to_scope",
  "spare_view.rs": "shows nothing; locked when a window takes it", "bridge.rs": "the dialog: the shell's own text, which loads nothing",
});
/** Client files that show a frame which runs scripts of its own. Each is a document without an origin, so no channel reaches it. */
export const SCRIPT_FRAMES = Object.freeze(["ExtensionFrame.js", "PreviewEngine.js"]);
/** Every channel a page has into the shell, by the file that registers it (native_bridge.rs). */
export const MESSAGE_HANDLERS = Object.freeze({
  "supervisor.rs": ["appmageWindow"], "lock.rs": ["lock", "backdrops"], "overlay.rs": ["overlay"], "login.rs": ["greeter"],
  // The tab's own five live in a script world its pages cannot reach (PAGE_WORLD); "browser" is the chrome's.
  "browser.rs": ["tls_bypass", "network_action", "retain_tab", "web_content", "tab_edited", "password_manager", "browser"],
  "bridge.rs": ["appmageDialog", "appmageDialogResult"], "experience_bridge.rs": ["experienceBridge"],
  "desktop.rs": ["loader", "desktop", "desktop", "overlay", "loader"], "browser_process.rs": ["browserProcess", "overlay", "loader"],
  "file_access.rs": ["appmageFS"],
  // Wallpaper pictures for the other monitors, from the desktop, sign-in and lock pages.
  "outputs.rs": ["backdrops"],
  // A page asks for its session cookie again. It never gets the token itself.
  "session_cookie.rs": ["session"],
});
/** Who may call a route (ACCESS in user-session-server/src/shared/inert-files.js). */
export const ACCESS = Object.freeze(["session", "login", "link"]);
/** Every path the gateway answers itself. A new one is added here once its caller and its bytes are decided. */
export const GATEWAY_PATHS = Object.freeze(["/runtime", "/api/health", "/healthz", "/api/session/refresh", "/api/session/app-token", "/rpc",
  "/app-packages/", "/app-sdk/", "/api/", "/node_modules/", "/apps/", "/assets/", "/experience-asset-cache/", "/experience-host/",
  "/experience-project/", "/logo.png", "/public/logo.png", "/api/chat/media/", "/api/blobs/", "/api/contacts/photo/", "/api/files/stream", "/api/media/stream",
  "/__appmage/boot.js", "/", "/index.html"]);
/** Every program that opens a network port, with how it decides whom it answers. Anything else listens on a unix
 *  socket, or is a node:http server that starts with refuseOtherHosts(). */
export const NETWORK_LISTENERS = Object.freeze({
  "subsystems/web-runtime/apps/user-session-server/src/gateway/GatewayServer.js": "the gateway: classifyHost() first, then the session token",
  "subsystems/web-runtime/apps/system-ui-server/src/server/ai/sandbox/bridge.mjs": "loopback inside the Assistant's own network namespace, nothing outside it can connect",
  "subsystems/mesh/edge/crates/edge/src/edge.rs": "the public relay server, not part of the OS image; TLS and signed tickets",
});
/** The only files that read or write a stored password hash. A password is checked by PAM (appmage-pam-auth), never here. */
export const PASSWORD_HASH_FILES = Object.freeze({
  "mkosi.extra/usr/lib/appmage/appmage_dbus_server/users.py": "writes the hash of a new account or a new password",
  "mkosi.extra/usr/lib/appmage/appmage_dbus_server/administrators.py": "whether an account has a usable password at all; compares none",
  "mkosi.extra/usr/lib/appmage/migrate-classic-user-to-homed": "moves the hash of a local account into its home record",
  "mkosi.extra/usr/lib/appmage/appmage-installerd.py": "the installer, for an account on a disk that is not running",
});
/** Client files that pass the whole address on as text without acting on it (what the controller reports). */
const ADDRESS_REPORTERS = ["core/UiController.js", "client/ui-controller.js", "core/LaunchParameters.js"];
/** Files whose routes send only files of the image. */
export const SYSTEM_BYTES = Object.freeze(["app-package-assets.js", "OSDesktopInitService.js", "StudioPreview.js"]);
/** The fragment is only a playback time, on the Studio preview page. */
const FRAGMENT_FILES = ["PreviewPage.js"];

/** Parts of the shell's own pages that are not a value: text the same file makes, by placeholder. */
export const OWN_TEXT = Object.freeze({
  "native_bridge.rs": ["guard", "send", "post", "arguments"],
  "network_notice.rs": ["class(*primary)", "details", "buttons", "dir"],
  "bridge.rs": ["shadow", "input_tag", "secondary_button", "input_html", "trust_html", "input_type", "nonce", "list", "detail", "items", "dir", "transactional", "secondary_answers", "color_scheme",
    // DialogTheme: every field passed page_text::style_value.
    "bg", "panel", "panel_blur", "text", "muted", "accent", "border"],
});
/** Every method the page shown before sign-in may call: the ones declared `loginScreen: true`, and no others. */
export const LOGIN_METHODS = Object.freeze(["AuthRpc.getClientConfig", "AuthRpc.getUserRolePermissions", "AuthRpc.isLoggedIn",
  "AuthRpc.subscribeToAuthorizedChannels", "DesktopSessionRpc.getSessionState", "DesktopSessionRpc.requestAction",
  "OSConfigurationRpc.getActiveKeyboard", "OSConfigurationRpc.getFirstBootStatus", "OSConfigurationRpc.getGreeterSettings", "OSConfigurationRpc.getKeyboardState", "OSConfigurationRpc.getLoginUserRecords",
  "OSConfigurationRpc.getLoginUsers", "OSConfigurationRpc.getSettings", "OSConfigurationRpc.recordLastLoginUser",
  "OSConfigurationRpc.saveGreeterSettings", "OSConfigurationRpc.switchKeyboardLayout", "OSConfigurationRpc.useLoginKeyboard", "PlatformRpc.getConnectivity", "PlatformRpc.waitForConnectivity",
  // A person must see that somebody may be watching before they type a password. {showing, kind} and nothing else.
  "RemoteSignRpc.getLoginSign",
  "SystemRpc.connectHiddenWifi", "SystemRpc.connectWifi", "SystemRpc.getSystemControls", "SystemRpc.getWifiStatus",
  "SystemRpc.listUsersWithDetails", "SystemRpc.resetPasswordWithRecoveryKey", "SystemRpc.scanWifiNetworks",
  "SystemRpc.setWifiPower", "ThemeRpc.getReadySurfaces", "ThemeRpc.getTheme", "ThemeRpc.ping", "WallpaperRpc.getWallpapers"]);

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const blank = (part) => part.replace(/[^\n]/gu, " ");
const rustCode = (text) => text.replace(/^#\[cfg\(test\)\]\n(?:#\[.*\]\n)*(?:pub )?(?:mod|fn) [\s\S]*?^\}/gmu, blank).replace(/^\s*\/\/.*$/gmu, "");
/** Comments blanked, lines kept. Only whole-line and block comments: an address holds `//` too. */
const jsCode = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, blank).replace(/^\s*\/\/.*$/gmu, blank);

export function shellProblems(name, source) {
  const text = rustCode(source);
  const problems = [];
  if (/\bsession_cookie::/u.test(text) && !TOKEN_FILES.includes(name)) problems.push(`${name}: gives the session to a view that is not listed in TOKEN_FILES`);
  const views = [...text.matchAll(/\bWebView::(?:builder|new)\(\)/gu)].length;
  if (views !== (WEBVIEWS[name] || 0)) problems.push(`${name}: makes ${views} WebViews, ${WEBVIEWS[name] || 0} listed; say in WEBVIEWS what a new one may show`);
  if (/\bObject::(?:new|builder|with_type|with_mut_values)\b/u.test(text)) problems.push(`${name}: makes an object by type; make a WebView with WebView::builder() so it is counted`);
  if (/\bTcpListener::bind\(|\bTcpSocket::new/u.test(text)) problems.push(`${name}: listens on a network port, which every account of the computer can open; use a socket in XDG_RUNTIME_DIR (toplevel.rs)`);
  const handlers = [];
  for (const match of text.matchAll(/native_bridge::register(?:_with_reply)?\(\s*&?\w+,\s*(?:"([^"]*)")?/gu)) handlers.push(match[1] ?? null);
  if (name !== "native_bridge.rs") {
    // The Browser's tabs hold their own helpers in a world of their own.
    for (const match of text.matchAll(/register_script_message_handler\w*\s*\(\s*(?:"([^"]*)")?([^;\n]*)/gu)) {
      handlers.push(match[1] ?? null);
      if (name !== "browser.rs" || !/^,\s*Some\(PAGE_WORLD\)/u.test(match[2])) problems.push(`${name}:${lineOf(text, match.index)}: registers a handler itself; every frame of a page reaches one in the page's world. Use native_bridge::register`);
    }
  } else if (/register_script_message_handler\w*\([^)]*(?:None|null)/u.test(text)) problems.push(`${name}: registers a handler outside the shell's private world`);
  const kept = [...text.matchAll(/bridge_policy::lock_to_first_party\(&/gu)].length;
  if (views && !KEPT_BY[name] && kept !== views) problems.push(`${name}: ${views} WebViews, ${kept} kept on the system's own pages; call bridge_policy::lock_to_first_party for each`);
  const listed = MESSAGE_HANDLERS[name] || [];
  if (JSON.stringify([...handlers].sort()) !== JSON.stringify([...listed].sort())) problems.push(`${name}: registers the message handlers [${handlers.join(", ")}], listed [${listed.join(", ")}]; say in MESSAGE_HANDLERS which pages reach a new one`);
  if (name === "browser.rs") {
    for (const match of text.matchAll(/\.load_uri\(([^)]*)\)/gu)) {
      if (!["address", "&url"].includes(match[1].trim())) problems.push(`${name}:${lineOf(text, match.index)}: opens an address without open_in_tab`);
    }
    if (!/connect_decide_policy\([\s\S]{0,2000}?tab_answer\(/u.test(text)) problems.push(`${name}: a tab's policy no longer starts with tab_answer`);
  }
  return problems;
}

/** Every action of the `desktop` channel has a line in the one list of who may send it. */
export function actionProblems(desktop, policy) {
  const start = desktop.indexOf("\nfn handle_desktop_message(");
  const handler = desktop.slice(start, desktop.indexOf("\n}\n", start));
  const problems = [];
  const lookup = handler.indexOf("bridge_policy::allows(sender, &data)");
  if (start < 0 || lookup < 0 || lookup > handler.indexOf("match action {")) problems.push("desktop.rs: an action runs before bridge_policy::allows() was asked");
  const taken = [...handler.matchAll(/^ {8}((?:"\w+"(?: \| )?)+) => \{$/gmu)].flatMap((match) => match[1].split(" | ").map((part) => part.slice(1, -1)));
  const listed = [...policy.matchAll(/^ {4}action\("(\w+)"/gmu)].map((match) => match[1]);
  for (const name of taken) if (!listed.includes(name)) problems.push(`desktop.rs: takes "${name}"; say in ACTIONS (bridge_policy.rs) who may send it`);
  for (const name of listed) if (!taken.includes(name)) problems.push(`bridge_policy.rs: lists "${name}", which desktop.rs does not take`);
  return problems;
}

/** Splits a macro's arguments at its own commas; strings (raw ones too) stay whole. */
function macroArguments(text, start) {
  const parts = [];
  let depth = 1, from = start, at = start;
  while (at < text.length && depth) {
    const string = /^(?:r(#*)"[\s\S]*?"\1|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\.)')/u.exec(text.slice(at));
    if (string) { at += string[0].length; continue; }
    if ("([{".includes(text[at])) depth += 1;
    else if (")]}".includes(text[at])) depth -= 1;
    if (depth === 0 || (depth === 1 && text[at] === ",")) { parts.push(text.slice(from, at).trim()); from = at + 1; }
    at += 1;
  }
  return parts.filter(Boolean);
}

/** A script or page the shell writes gets every value through page_text.rs, never between quotes of its own. */
export function pageTextProblems(name, source) {
  const text = rustCode(source);
  const problems = [];
  const safe = /^&?(?:crate::)?page_text::(?:js|html)\(/u;
  for (const match of text.matchAll(/\bformat!\(/gu)) {
    const [literal = "", ...rest] = macroArguments(text, match.index + match[0].length);
    if (!/<\/?[a-z!][^>]*>|\bwindow\.|\bdocument\.|\blocation\.|\bfunction\b|\) =>|\breturn\b/iu.test(literal)) continue;
    const named = new Map(), positional = [];
    for (const part of rest) { const pair = /^(\w+)\s*=\s*(?!=)([\s\S]*)$/u.exec(part); if (pair) named.set(pair[1], pair[2]); else positional.push(part); }
    let next = 0;
    for (const hole of literal.replace(/\{\{|\}\}/gu, "").matchAll(/\{(\w*)(?::[^}]*)?\}/gu)) {
      let value = hole[1] === "" ? positional[next++] : /^\d+$/u.test(hole[1]) ? positional[Number(hole[1])] : named.get(hole[1]) ?? hole[1];
      if (value === undefined || safe.test(value) || (OWN_TEXT[name] || []).includes(hole[1] || value) || /^[A-Z][A-Z0-9_]*$/u.test(value)) continue;
      const before = /^\w+$/u.test(value) && [...text.slice(0, match.index).matchAll(new RegExp(`\\blet ${value}(?:: \\w+)? = `, "gu"))].at(-1);
      if (before && safe.test(text.slice(before.index + before[0].length))) continue;
      problems.push(`${name}:${lineOf(text, match.index)}: writes ${value} into a page or a script as it is; pass it through page_text::js() or page_text::html()`);
    }
  }
  return problems;
}

/** The session is a cookie page script cannot read: no page code holds a token or handles cookies. */
export function sessionProblems(name, source) {
  const problems = [];
  for (const match of jsCode(source).matchAll(/\bdocument\s*\??\.\s*cookie\b|appmage_session|osSessionToken|\bAIOS_\w*TOKEN\b/gu)) {
    problems.push(`${name}:${lineOf(source, match.index)}: ${match[0]}: page script never holds the session token; a request to the system origin carries it by itself`);
  }
  return problems;
}

/** No secret and no place a person has been reaches the session's log (structured-logging-standard.md). */
export function logProblems(name, source) {
  const text = rustCode(source);
  const problems = [];
  for (const match of text.matchAll(/\be?println!\(|\blog_info\(&format!\(/gu)) {
    const [literal = "", ...rest] = macroArguments(text, match.index + match[0].length);
    const said = [...rest, ...[...literal.matchAll(/\{(\w+)[^}]*\}/gu)].map((hole) => hole[1])].filter((part) => !/\.(?:is_some|is_none|is_empty|len)\(\)$|\.split\(':'\)\.next\(\)/u.test(part));
    const at = `${name}:${lineOf(text, match.index)}`;
    if (said.some((part) => /token|password|secret|cookie|\benv\b|\bcmd\b/iu.test(part))) problems.push(`${at}: writes a secret to the log; say only that there is one`);
    if (said.some((part) => /\b(?:uri|url|address|origin|title|query)\b/u.test(part))) problems.push(`${at}: writes an address or a title to the log; a session's log never says where a person has been`);
  }
  if (name === "browser.rs" && /setup_webview_logging\(/u.test(text)) problems.push(`${name}: logs the addresses of a Browser tab`);
  return problems;
}

/** Views that get their profile where they are taken: the pool's in desktop.rs. */
const PROFILED_ELSEWHERE = Object.freeze(["external_app.rs"]);

/** What a view may do is its named profile's (view_profile.rs), never a setting made beside it. */
export function profileProblems(name, source) {
  const text = rustCode(source);
  // Without it the Menu key and Shift+F10 open a menu nobody sees, which takes every later key.
  if (name === "view_profile.rs") return /pub fn apply\([^}]*\}\s*keep_menu_key\(webview\);/u.test(text) && /action_set_enabled\("menu\.popup", false\)/u.test(source) ? [] : [`${name}: every view keeps the Menu key for its page (keep_menu_key)`];
  const problems = [];
  for (const match of text.matchAll(/\.set_(?:enable_\w+|allow_\w+|media_playback_\w+|hardware_acceleration_policy|javascript_\w+|feature_enabled)\(/gu)) {
    problems.push(`${name}:${lineOf(text, match.index)}: ${match[0].slice(1, -1)}: WebKit settings are set only in view_profile.rs; add it to the profile it belongs to`);
  }
  if (/\bapply_settings\(/u.test(text) && !/\bkeep_menu_key\(/u.test(text)) problems.push(`${name}: a view that gets shared settings also needs keep_menu_key (view_profile.rs)`);
  const views = WEBVIEWS[name] || 0;
  const profiles = [...text.matchAll(/\bProfile::\w+/gu)].length;
  if (profiles < views && !PROFILED_ELSEWHERE.includes(name)) problems.push(`${name}: ${views} WebViews, ${profiles} view profiles; name one for each (view_profile.rs)`);
  return problems;
}

/** A frame that runs scripts of its own is on the reviewed list, and never keeps our origin. */
export function frameProblems(name, source) {
  const problems = [];
  for (const match of jsCode(source).matchAll(/sandbox["']?\s*[,=:]\s*["'`]([^"'`]*)/gu)) {
    const flags = match[1].split(/\s+/u);
    if (!flags.includes("allow-scripts")) continue;
    const at = `${name}:${lineOf(source, match.index)}`;
    if (flags.includes("allow-same-origin")) problems.push(`${at}: a frame with allow-scripts and allow-same-origin is not a sandbox`);
    else if (!SCRIPT_FRAMES.includes(path.basename(name))) problems.push(`${at}: a frame that runs scripts; decide what it may show, then add the file to SCRIPT_FRAMES`);
  }
  return problems;
}

/** The address parameters a client file reads: [name or null when computed, index]. */
export function addressReads(source) {
  const text = jsCode(source);
  const reads = [];
  const take = (from, index) => {
    const call = /^\s*\??\.(?:get|getAll|has)\(\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)`|([^)]*))/u.exec(text.slice(from, from + 200));
    if (call) reads.push([call[1] ?? call[2] ?? call[3] ?? null, index]);
    return Boolean(call);
  };
  const variables = new Set();
  // `new URLSearchParams(<something of the address>)`, read directly or kept in a variable.
  for (const match of text.matchAll(/new URLSearchParams\(/gu)) {
    let depth = 1, end = match.index + match[0].length;
    while (depth && end < text.length) { if (text[end] === "(") depth += 1; else if (text[end] === ")") depth -= 1; end += 1; }
    const argument = text.slice(match.index + match[0].length, end - 1);
    if (!/\blocation\b|^\s*search\s*$/u.test(argument)) continue;
    if (take(end, match.index)) continue;
    const statement = text.slice(text.lastIndexOf("\n", match.index) + 1, match.index);
    const variable = /(?:const|let|var)\s+(\w+)\s*=(?!=)[^;]*$/u.exec(statement)?.[1];
    if (variable) variables.add(variable); else reads.push([null, match.index]);
  }
  // `new URL(location.href).searchParams`, directly or through a variable.
  for (const match of text.matchAll(/(?:(?:const|let|var)\s+(\w+)\s*=\s*)?new URL\((?:window\.|globalThis\.)?location\.href\)(\.searchParams)?/gu)) {
    if (match[2]) { if (!take(match.index + match[0].length, match.index)) reads.push([null, match.index]); } else if (match[1]) variables.add(`${match[1]}.searchParams`);
  }
  for (const variable of variables) {
    const pattern = new RegExp(`(?<![\\w.])${variable.replace(".", "\\.")}(?=\\s*\\??\\.(?:get|getAll|has)\\()`, "gu");
    for (const match of text.matchAll(pattern)) take(match.index + match[0].length, match.index);
    for (const match of text.matchAll(new RegExp(`(?:fromEntries\\(|\\.\\.\\.|\\bof\\s+)${variable.replace(".", "\\.")}\\b`, "gu"))) reads.push([null, match.index]);
  }
  return { text, reads };
}

export function clientProblems(name, source, allowed) {
  const { text, reads } = addressReads(source);
  const problems = [];
  for (const [parameter, index] of reads) {
    if (parameter === null) problems.push(`${name}:${lineOf(text, index)}: reads address parameters whose names are not written out; use displayParameter()`);
    else if (parameter === "tab") problems.push(`${name}:${lineOf(text, index)}: reads "tab" as written in the address; displayParameter() or launchParameter() give it only as a plain name or path`);
    else if (!allowed.has(parameter)) problems.push(`${name}:${lineOf(text, index)}: reads "${parameter}" from its address; deliver it as a launch intent (launchParameter())`);
  }
  // The address as text (`location.search.slice(1)`, `document.URL`), taken apart by hand.
  if (!ADDRESS_REPORTERS.some((file) => name.endsWith(file))) {
    for (const match of text.matchAll(/\blocation\s*\??\.\s*search\b|\{[^{}=]*\bsearch\b[^{}=]*\}\s*=\s*(?:window\.|globalThis\.)?location\b|\bdocument\.(?:URL|documentURI)\b|\blocation\s*\??\.\s*(?:href|toString\(\))\s*\??\.\s*(?:split|slice|substring|substr|match|matchAll|replace|indexOf|includes)\(/gu)) {
      const line = text.slice(text.lastIndexOf("\n", match.index) + 1, match.index);
      const parsed = /new URLSearchParams\(\s*(?:window\.|globalThis\.)?$/u.test(line) || /^export function installerStartTab\(search = globalThis\.$/u.test(line);
      const assigned = /^\s*=(?!=)/u.test(text.slice(match.index + match[0].length));
      if (!parsed && !assigned) problems.push(`${name}:${lineOf(text, match.index)}: takes its address apart by hand; use launchParameter() or displayParameter()`);
    }
  }
  if (!FRAGMENT_FILES.includes(path.basename(name))) {
    for (const match of text.matchAll(/\blocation\??\.hash\b(?!\s*=[^=])/gu)) problems.push(`${name}:${lineOf(text, match.index)}: reads the address's fragment`);
  }
  return problems;
}

/** Programs and units of the image that open one of our pages by its address. */
export function addressProblems(name, source, allowed) {
  const problems = [];
  for (const match of source.matchAll(/(?:localhost|127\.0\.0\.1):7070\/[^\s"'<>)]*\?([^\s"'<>)]*)/gu)) {
    if (/^\/(?:assets|api)\//u.test(match[0].slice(match[0].indexOf("7070") + 4))) continue;
    for (const pair of match[1].split("&")) {
      const parameter = pair.split("=")[0];
      if (parameter && !parameter.startsWith("$") && !allowed.has(parameter)) problems.push(`${name}:${lineOf(source, match.index)}: puts "${parameter}" in a page's address; launch the app with DesktopAppRegistryRpc.launchApp`);
    }
  }
  // Parts put together before they join the address: `more="&name=..."`.
  if (/^#!.*\b(?:ba|z|da)?sh\b/u.test(source)) {
    for (const match of source.matchAll(/["']&(\w+)=/gu)) {
      if (!allowed.has(match[1])) problems.push(`${name}:${lineOf(source, match.index)}: puts "${match[1]}" in a page's address; launch the app with DesktopAppRegistryRpc.launchApp`);
    }
  }
  return problems;
}

export function routeProblems(name, source) {
  const text = jsCode(source);
  const problems = [];
  for (const match of text.matchAll(/\.registerHandler\(\s*/gu)) {
    const rest = text.slice(match.index + match[0].length, match.index + 400);
    if (rest.startsWith(")")) continue; // a service's own method of that name
    const record = /^(?:"[^"]*"|'[^']*'|`[^`]*`|[\w.]+)\s*,\s*\{\s*access:\s*"(\w+)",\s*bytes:\s*"(system|user|remote)"/u.exec(rest);
    if (!record) problems.push(`${name}:${lineOf(text, match.index)}: a route without { access, bytes }`);
    else if (!ACCESS.includes(record[1])) problems.push(`${name}:${lineOf(text, match.index)}: "${record[1]}" is not a known access: ${ACCESS.join(", ")}`);
    else if (record[2] === "system" && !SYSTEM_BYTES.includes(path.basename(name))) problems.push(`${name}:${lineOf(text, match.index)}: says its bytes are the system's own; add the file to SYSTEM_BYTES only when every file it sends is part of the image`);
  }
  return problems;
}

/** The gateway's own path branches: compared, prefixed or matched. */
export function gatewayProblems(source) {
  const text = jsCode(source);
  const problems = [];
  const branch = /pathname\s*(?:===|==|!==|!=)\s*(["'`][^"'`]*["'`]|[\w.]+)|pathname\.(?:startsWith|endsWith|includes|match)\(\s*(["'`][^"'`]*["'`]|\/[^\n]*?\/\w*|[\w.]+)|(\/\^[^\n]*?\/\w*|\b[A-Z_]{3,})\.(?:exec|test)\(\s*url\.pathname/gu;
  const known = new Set(['"."', "prefix", "APP_ROUTE", "/^\\/app-packages\\/([a-zA-Z0-9_-]+)\\/(src\\/client|assets)\\/(.+)$/u"]);
  for (const match of text.matchAll(branch)) {
    const path = match[1] ?? match[2] ?? match[3];
    const literal = /^["'`](.*)["'`]$/u.exec(path)?.[1];
    if (!known.has(path) && !(literal && (GATEWAY_PATHS.includes(literal) || literal === "/rpc"))) problems.push(`GatewayServer.js:${lineOf(text, match.index)}: answers ${path} itself; decide who may call it and who controls its bytes, then add it to GATEWAY_PATHS`);
  }
  return problems;
}

const SENDS = /(?:\b(?:io|socket|target|events|eventManager)|getEventManager\??\.?\(\)|\bgetIo\(\)|\b\w+Bus\([^()\n]*\)|\b(?:to|transientTarget)\??\.?\([^()\n]*(?:\([^()]*\))?[^()\n]*\))\s*\??\.\s*emit(?:Where)?\s*(?:\?\.)?\(\s*(?:(["'`])([^"'`$]*)\1|([^,)\s]+))/gu;
const WRAPPED = /\bthis\.(?:_broadcast|_emitClient|_emit)\(\s*(["'`])([^"'`$]*)\1/gu;

/**
 * Every event a session sends is in EVENT_TOPICS. A name that is not written out there and then is
 * named in a comment on the same line or the one above: `// events: a, b`.
 */
export function eventProblems(name, source, topics) {
  const lines = source.split("\n");
  const text = jsCode(source);
  const problems = [];
  const declared = (topic, index) => { if (!Object.hasOwn(topics, topic)) problems.push(`${name}:${lineOf(text, index)}: sends "${topic}", which has no audience; add it to EVENT_TOPICS (shared/event-topics.js)`); };
  for (const match of text.matchAll(SENDS)) {
    if (match[3] === undefined) { declared(match[2], match.index); continue; }
    const line = lineOf(text, match.index);
    const named = /\/\/ events: ([^\n]+)/u.exec(`${lines[line - 2] || ""}\n${lines[line - 1]}`)?.[1];
    if (!named) problems.push(`${name}:${line}: sends an event whose name is not written out; name every one it can be in a comment: // events: a, b`);
    else for (const topic of named.split(",").map((part) => part.trim())) declared(topic, match.index);
  }
  for (const match of text.matchAll(WRAPPED)) declared(match[2], match.index);
  // The session's server has no such call: with ?. it says nothing, and no window ever hears of the change (Calendar was silent so).
  for (const match of text.matchAll(/\bappServer\??\.broadcast\b/gu)) problems.push(`${name}:${lineOf(text, match.index)}: appServer.broadcast doesn't exist; events go through appServer.io.emit`);
  return problems;
}

/** The events a source sends, by name. */
export function sentEvents(source) {
  const text = jsCode(source), named = [...source.matchAll(/\/\/ events: ([^\n]+)/gu)].flatMap((match) => match[1].split(",").map((part) => part.trim()));
  return [...[...text.matchAll(/\bemit(?:Where)?\s*(?:\?\.)?\(\s*(["'`])([^"'`$]+)\1/gu), ...text.matchAll(WRAPPED)].map((match) => match[2]), ...named];
}

const LISTENS = /\b_?socket\??\.on\??\.?\(\s*(["'`])([^"'`$]+)\1/gu;
const LISTENS_THROUGH = /\blisten\(\s*(["'`])([^"'`$]+)\1/gu; // a helper of the file: listen = (event, …) => socket.on(event, …)
/** What the connection itself says; no session sends these. */
const CONNECTION = new Set(["connect", "connect_error", "disconnect", "reconnect", "rpcResponse"]);

/** A page that waits for an event nobody sends never hears of the change (Mail once missed every added account so). */
export function unheardProblems(name, source, sent) {
  const text = jsCode(source);
  const helper = /\bsocket\??\.on\??\.?\(event,/u.test(text) ? text.matchAll(LISTENS_THROUGH) : [];
  return [...text.matchAll(LISTENS), ...helper].filter((match) => !sent.has(match[2]) && !CONNECTION.has(match[2]))
    .map((match) => `${name}:${lineOf(text, match.index)}: listens for "${match[2]}", which nothing sends`);
}

/** Every inbound event names who may send it, first in its record (session/main.js). */
export function inboundProblems(source) {
  const table = /export const INBOUND_EVENTS = Object\.freeze\(\{\n([\s\S]*?)^\}\);/mu.exec(source)?.[1];
  if (!table) return ["main.js: INBOUND_EVENTS is gone"];
  return [...jsCode(table).matchAll(/^ {2}(\S[^\n]*)$/gmu)].filter((match) => !/^"[^"]+": \{ audience: (?:PERSON_ONLY|WITH_LOGIN|EVERY_SURFACE)\b/u.test(match[1]))
    .map((match) => `main.js: the inbound event ${match[1].slice(0, 60)} does not say who may send it; start its record with audience:`);
}

/** The methods a file opens to the login screen. */
export function loginMethods(source) {
  const text = jsCode(source);
  const component = /export\s+default\s+class\s+(\w+)/u.exec(text)?.[1];
  return [...text.matchAll(/@rpcMethod\((?:(?!@rpcMethod\()[\s\S])*?\n\s*(?:async\s+)?(\w+)\s*\([^\n]*\{/gu)]
    .filter((match) => /\bloginScreen\s*:/u.test(match[0])).map((match) => `${component}.${match[1]}`);
}

/** A node:http listener answers only for its own names (user-session-server/src/shared/own-host.js). */
export function listenerProblems(name, source) {
  const listed = Object.hasOwn(NETWORK_LISTENERS, name);
  const unlisted = (text, pattern) => listed ? [] : [...text.matchAll(pattern)].map((match) =>
    `${name}:${lineOf(text, match.index)}: a network listener nobody listed; use a unix socket, or add it to NETWORK_LISTENERS with how it decides whom it answers`);
  if (name.endsWith(".rs")) return unlisted(source.split(/^#\[cfg\(test\)\]/mu)[0].replace(/^\s*\/\/.*$/gmu, ""), /\bTcpListener::bind\b/gu);
  if (!/\.m?js$/u.test(name)) return unlisted(source.replace(/^\s*#.*$/gmu, ""), /\b(?:HTTPServer|TCPServer|start_server|create_server|TCPSite|run_app)\(|\.bind\(\(/gu);
  const text = jsCode(source);
  const problems = unlisted(text, /\bBun\.(?:serve|listen)\(\{(?!\s*unix:)|\bnew WebSocketServer\(\{[^}]*\bport\b|\.listen\(\s*(?:Number\(|\d|[\w.]*[pP]ort\b|\{[^}]*\bport\b)/gu)
    .filter(() => !/\brefuseOtherHosts\(/u.test(text));
  for (const match of text.matchAll(/\bhttps?\.createServer\(/gu)) {
    if (!/^[^\n]*(?:\n[^\n]*)?\brefuseOtherHosts\(/u.test(text.slice(match.index))) problems.push(`${name}:${lineOf(text, match.index)}: an HTTP listener that does not start with refuseOtherHosts()`);
  }
  return problems;
}

export function passwordProblems(name, source) {
  if (Object.hasOwn(PASSWORD_HASH_FILES, name)) return [];
  const text = /\.m?js$/u.test(name) ? jsCode(source) : source.split(/^#\[cfg\(test\)\]/mu)[0].replace(/^\s*(?:#|\/\/).*$/gmu, "");
  const match = /\/etc\/shadow\b|\bhashedPassword\b|\bopenssl\b["',\s]+passwd\b|\bcrypt\.crypt\(|\bunix_chkpwd\b/u.exec(text);
  return match ? [`${name}:${lineOf(text, match.index)}: reads a stored password hash; ask PAM (appmage-pam-auth) instead`] : [];
}

/** The gateway opens files of the system only, from listed roots. Everything of an account is opened by that
 *  account's session (session/OwnFiles.js), which the gateway asks through AccountFiles.js. */
export function gatewayOpenProblems(name, source) {
  const text = jsCode(source);
  const problems = [];
  const trusted = /^\{\s*root:\s*(?:coreAssets|loginAssets|path\.join\(applicationRoot,|this\.sdkRoot|appRoot\b|app\.root\b|"\/usr\/|"\/var\/lib\/appmage\/assets\/objects\/)/u;
  for (const match of text.matchAll(/\bnew AssetServer\(\{[^]*?\}\)/gu)) if (!trusted.test(match[0].slice("new AssetServer(".length))) problems.push(`${name}:${lineOf(text, match.index)}: files served from a root nobody listed; an account's files come from its session (AccountFiles.js)`);
  if (name.endsWith("GatewayServer.js")) for (const match of text.matchAll(/\bBun\.file\((?!"\/usr\/)|(?<![.\w])(?:readFile|open|createReadStream)\((?!ws)/gu)) problems.push(`${name}:${lineOf(text, match.index)}: opens a file by name; an account's files come from its session (AccountFiles.js)`);
  return problems;
}

/** Every command that hands a file to the session is one `just sync` deploys. */
export function wrapperProblems(wrappers, syncScript) {
  const list = /for file in (appmage-terminal [^;]*); do/u.exec(syncScript)?.[1].split(/\s+/u) || [];
  return wrappers.filter((name) => !list.includes(name)).map((name) => `mkosi.extra/usr/bin/${name}: opens files through the session but scripts/sync-all.sh does not deploy it; add it to the app wrappers there`);
}

/** An app never speaks as the system: its dialogs and file windows are titled with the name in its install record,
 *  and no package or program may carry the system's name (SystemName.js). `sources` by file name. */
export function namedAppProblems(sources) {
  const problems = [];
  const needs = (file, pattern, what) => { if (!pattern.test(sources[file] || "")) problems.push(`${file}: ${what}`); };
  needs("bridge.rs", /let Requester::App \{ name, from \} = self[\s\S]*?request\["title"\] = json!\(name\);[\s\S]*?Some\(request\)/u, "Requester::vet gives an app's dialog the app's name as its title");
  needs("bridge.rs", /pub fn route_script_dialogs\([^{]*\{\s*if let Requester::App \{ name, \.\. \} = &requester \{\s*name_file_window\(webview, name\);/u, "an app's file window has the app's name as its title");
  needs("AppPackages.js", /readsAsSystem\(m\.name\)/u, "a package may not carry the system's name");
  needs("OSNotificationService.js", /runs \|\| !readsAsSystem\(notif\.appName\)/u, "a notification of an app or a program may not carry the system's name");
  for (const [file, source] of Object.entries(sources)) {
    if (!/\b(?:openTransientSurface|askPerson)\(/u.test(source) || !/^(?:FilePicker|PermissionPrompt|SitePermissions)\.js$/u.test(file)) continue;
    const titles = source.match(/^\s*title: .*$/gmu) || [];
    if (!titles.length || titles.some((line) => !/title: t\("[^"]*\{app\}/u.test(line))) problems.push(`${file}: the title of a question for an app names the app`);
  }
  return problems;
}

async function filesUnder(directory, keep) {
  const found = [];
  for (const entry of await readdir(path.join(root, directory), { withFileTypes: true }).catch(() => [])) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) { if (!["node_modules", "__pycache__", "vendor", "vendors", "tests", "target"].includes(entry.name)) found.push(...await filesUnder(file, keep)); }
    else if (entry.isFile() && keep(entry.name)) found.push(file);
  }
  return found;
}

export async function check() {
  const read = (file) => readFile(path.join(root, file), "utf8");
  const { DISPLAY_PARAMETERS } = await import(pathToFileURL(path.join(root, runtime, "apps/system-ui-server/src/client/core/LaunchParameters.js")));
  const allowed = new Set(Object.keys(DISPLAY_PARAMETERS));
  const script = (name) => /\.m?js$/u.test(name) && !name.includes(".transpiled.") && !name.endsWith(".generated.js");
  const problems = [];
  const counts = { shell: 0, clients: 0, programs: 0, routes: 0 };

  const { EVENT_TOPICS } = await import(pathToFileURL(path.join(root, runtime, "apps/user-session-server/src/shared/event-topics.js")));
  const login = [];
  const sent = new Set(), pages = [];
  const seen = new Set();
  for (const file of await filesUnder(`${runtime}/shell/src`, (name) => name.endsWith(".rs"))) {
    const name = path.relative(`${runtime}/shell/src`, file);
    seen.add(name);
    counts.shell += 1;
    const source = await read(file);
    problems.push(...shellProblems(name, source), ...pageTextProblems(name, source), ...profileProblems(name, source), ...logProblems(name, source));
  }
  problems.push(...actionProblems(await read(`${runtime}/shell/src/desktop.rs`), await read(`${runtime}/shell/src/bridge_policy.rs`)));
  for (const name of [...TOKEN_FILES, ...Object.keys(WEBVIEWS)]) if (!seen.has(name)) problems.push(`${name}: listed in check-shell-bridge.mjs but gone`);

  const programs = await filesUnder("mkosi.extra", (name) => !/\.(?:m?js|md|json|svg|png|css|html)$/u.test(name));
  const native = await filesUnder("subsystems", (name) => /\.(?:rs|py)$/u.test(name));
  for (const file of [...programs, ...native]) {
    const source = await read(file).catch(() => "");
    if (file.endsWith(".rs") || file.endsWith(".py") || /^#!.*\bpython/u.test(source)) problems.push(...listenerProblems(file, source));
    problems.push(...passwordProblems(file, source));
  }
  // The public source leaves a few of our own programs out; only the complete repository can tell a stale entry.
  const complete = await read("scripts/public-export/export.mjs").catch(() => "");
  if (complete) for (const file of Object.keys(NETWORK_LISTENERS)) if (!await read(file).catch(() => "")) problems.push(`${file}: listed in NETWORK_LISTENERS but gone`);

  const packages = [];
  for (const parent of ["apps", "packages"]) for (const entry of await readdir(path.join(root, runtime, parent), { withFileTypes: true })) if (entry.isDirectory()) packages.push(`${runtime}/${parent}/${entry.name}`);
  for (const folder of packages) {
    for (const file of await filesUnder(`${folder}/src/client`, script)) {
      if (file.endsWith("client/core/LaunchParameters.js")) continue;
      counts.clients += 1;
      const source = await read(file);
      pages.push([file, source]);
      problems.push(...clientProblems(file, source, allowed), ...frameProblems(file, source), ...sessionProblems(file, source));
    }
    for (const file of await filesUnder(`${folder}/src/server`, script)) {
      const source = await read(file);
      problems.push(...passwordProblems(file, source), ...listenerProblems(file, source), ...eventProblems(file, source, EVENT_TOPICS));
      for (const topic of sentEvents(source)) sent.add(topic);
      if (source.includes("@rpcMethod(")) login.push(...loginMethods(source));
      if (!source.includes(".registerHandler(")) continue;
      counts.routes += 1;
      problems.push(...routeProblems(file, source));
    }
  }
  for (const folder of ["mkosi.extra/usr/bin", "mkosi.extra/usr/lib", "mkosi.extra/usr/share/applications", "mkosi.extra/etc"]) {
    for (const file of await filesUnder(folder, () => true)) {
      const source = await read(file).catch(() => "");
      if (!source.includes(":7070/")) continue;
      counts.programs += 1;
      problems.push(...addressProblems(file, source, allowed));
    }
  }
  const session = `${runtime}/apps/user-session-server/src/session`;
  for (const file of await filesUnder(session, script)) {
    const source = await read(file);
    problems.push(...eventProblems(file, source, EVENT_TOPICS));
    for (const topic of sentEvents(source)) sent.add(topic);
  }
  for (const [file, source] of pages) problems.push(...unheardProblems(file, source, sent));
  problems.push(...inboundProblems(await read(`${session}/main.js`)));
  for (const method of login) if (!LOGIN_METHODS.includes(method)) problems.push(`${method}: open to the login screen, before anybody has signed in, but not in LOGIN_METHODS`);
  for (const method of LOGIN_METHODS) if (!login.includes(method)) problems.push(`${method}: in LOGIN_METHODS but not declared loginScreen: true`);
  problems.push(...gatewayProblems(await read(`${runtime}/apps/user-session-server/src/gateway/GatewayServer.js`)));
  for (const file of await filesUnder(`${runtime}/apps/user-session-server/src/gateway`, script)) problems.push(...gatewayOpenProblems(file, await read(file)));
  const wrappers = [];
  for (const file of await filesUnder("mkosi.extra/usr/bin", (name) => name.startsWith("appmage-"))) {
    if ((await read(file)).includes("DesktopAppRegistryRpc.launchApp")) wrappers.push(path.basename(file));
  }
  problems.push(...wrapperProblems(wrappers, await read("scripts/sync-all.sh")));
  const server = `${runtime}/apps/system-ui-server/src/server`;
  const named = [`${runtime}/shell/src/bridge.rs`, `${server}/creations/AppPackages.js`, `${server}/services/OSNotificationService.js`,
    ...["FilePicker.js", "PermissionPrompt.js", "SitePermissions.js"].map((name) => `${server}/permissions/${name}`)];
  problems.push(...namedAppProblems(Object.fromEntries(await Promise.all(named.map(async (file) => [path.basename(file), await read(file)])))));
  return { problems, counts };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, counts } = await check();
  if (problems.length) {
    process.stderr.write(`check-shell-bridge: ${problems.length} problem(s)\n${problems.map((problem) => `  ${problem}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-shell-bridge: ok (${counts.shell} shell files, ${counts.clients} client files, ${counts.routes} files with routes, ${counts.programs} programs)\n`);
}
