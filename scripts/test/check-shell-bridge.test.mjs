// The gate itself: what it lets through and what it stops (scripts/check-shell-bridge.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ACCESS, actionProblems, addressProblems, check, clientProblems, eventProblems, frameProblems, gatewayOpenProblems, gatewayProblems, inboundProblems, listenerProblems, loginMethods, logProblems, pageTextProblems, passwordProblems, profileProblems, routeProblems, sentEvents, sessionProblems, shellProblems, unheardProblems, wrapperProblems } from "../check-shell-bridge.mjs";

const allowed = new Set(["windowInstanceId", "tab"]);

test("the repository passes", async () => {
  const { problems, counts } = await check();
  assert.deepEqual(problems, []);
  assert.ok(counts.shell > 20 && counts.clients > 200 && counts.routes >= 6 && counts.programs >= 1, JSON.stringify(counts));
});

test("clients read only display parameters, however the address is taken apart", () => {
  const good = [
    'const id = new URLSearchParams(location.search).get("windowInstanceId");',
    'const params = new URLSearchParams(window.location.search);\nparams.has("windowInstanceId");\ndisplayParameter("tab");',
    'const url = new URL(other); url.searchParams.get("q");',
    'const q = new URLSearchParams({ q: text }); q.get("q");',
    '// location.hash is not used\nlocation.hash = "x";',
  ];
  for (const source of good) assert.deepEqual(clientProblems("App.js", source, allowed), [], source);
  const bad = [
    'new URLSearchParams(location.search).get("command");',
    "new URLSearchParams(globalThis.location?.search || '').get('file');",
    'const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();\nrun(params.get("cmd"));',
    'const params = new URLSearchParams(location.search);\nparams.get(name);',
    'JSON.parse(new URLSearchParams(location.search).get("tab"));',
    'const params = new URLSearchParams(location.search);\nconst all = Object.fromEntries(params);',
    'run(location.search.slice(1));',
    'const file = /file=([^&]+)/.exec(window.location.search)?.[1];',
    'const { search } = window.location;',
    'const [, query] = location.href.split("?");',
    'run(document.URL);',
    'open(Object.fromEntries(new URLSearchParams(location.search)));',
    'const here = new URL(location.href);\nrun(here.searchParams.get("run"));',
    'new URL(window.location.href).searchParams.get("run");',
    'run(decodeURIComponent(location.hash.slice(1)));',
  ];
  for (const source of bad) assert.equal(clientProblems("App.js", source, allowed).length, 1, source);
});

test("programs of the image put only display parameters in a page's address", () => {
  assert.deepEqual(addressProblems("p", "open http://localhost:7070/settings?tab=display\nhttp://localhost:7070/assets/icons?name=x", allowed), []);
  assert.equal(addressProblems("p", 'open "http://localhost:7070/draw?file=$FILE"', allowed).length, 1);
  assert.equal(addressProblems("p", '#!/usr/bin/env bash\nmore="&file=$1"\nurl="http://localhost:7070/draw?windowInstanceId=1${more}"', allowed).length, 1);
  assert.equal(addressProblems("p", "open 'http://127.0.0.1:7070/terminal?tab=x&command=ls'", allowed).length, 1);
});

test("every route has a record, and only listed files say their bytes are the system's", () => {
  assert.deepEqual(routeProblems("Any.js", 'files.registerHandler("/a", { access: "session", bytes: "user" }, handler);\nthis.registerHandler();'), []);
  assert.deepEqual(routeProblems("app-package-assets.js", 'files.registerHandler(entry.route, { access: "session", bytes: "system" }, handler);'), []);
  assert.equal(routeProblems("Any.js", 'files.registerHandler("/a", handler);').length, 1);
  assert.equal(routeProblems("Any.js", 'files.registerHandler("/a", { access: "anyone", bytes: "user" }, handler);').length, 1);
  assert.equal(routeProblems("Any.js", 'files.registerHandler("/a", { access: "session", bytes: "system" }, handler);').length, 1);
});

test("page script never holds the session token", () => {
  assert.deepEqual(sessionProblems("a.js", 'await fetch("/api/session/refresh", { method: "POST", credentials: "same-origin" });\n// not document.cookie'), []);
  for (const line of ["document.cookie = `a=${b}`;", "localStorage.getItem('appmage.osSessionToken')", "window.AIOS_OS_TOKEN = token;", 'if (name === "appmage_session") return value;']) assert.equal(sessionProblems("a.js", line).length, 1, line);
});

test("no secret and no address a person opened reaches the log", () => {
  for (const line of ['println!("start session: {:?}", cmd);', 'println!("token {token}");', 'eprintln!("ended for {}", view.uri().unwrap_or_default());', 'println!("[Browser] opening window {id}: {}", request.url);', 'eprintln!("for {origin}");']) assert.equal(logProblems("a.rs", line).length, 1, line);
  for (const line of ['println!("with a session token: {}", token.is_some());', 'eprintln!("refused a {} address", uri.split(\':\').next().unwrap_or_default());', 'println!("[Browser] opening window {id}");']) assert.deepEqual(logProblems("a.rs", line), [], line);
  assert.equal(logProblems("browser.rs", "crate::bridge::setup_webview_logging(&tab);").length, 1);
});

test("a web view has a named profile, and WebKit settings are set only there", () => {
  assert.deepEqual(profileProblems("overlay.rs", "configure_app_webview(&cm, &webview, Profile::System);\nmarker.set_enabled(false);\nsettings.set_gtk_application_prefer_dark_theme(true);"), []);
  const profile = readFileSync(new URL("../../subsystems/web-runtime/shell/src/view_profile.rs", import.meta.url), "utf8");
  assert.deepEqual(profileProblems("view_profile.rs", profile), []);
  // Without these the Menu key opens a menu nobody sees, and the page gets no key after it.
  assert.equal(profileProblems("view_profile.rs", profile.replace("    keep_menu_key(webview);\n", "")).length, 1);
  assert.equal(profileProblems("view_profile.rs", profile.replace('"menu.popup", false', '"menu.popup", true')).length, 1);
  assert.equal(profileProblems("browser.rs", "apply_settings(&settings, Profile::Tab);").length, 1);
  assert.equal(profileProblems("overlay.rs", "let webview = WebView::builder().build();").length, 1);
  for (const line of ["settings.set_enable_developer_extras(true);", "settings.set_allow_file_access_from_file_urls(true);", "s.set_feature_enabled(&feature, true);"]) assert.equal(profileProblems("main.rs", line).length, 1, line);
});

test("the token and new WebViews are for listed views, and tabs go through their policy", () => {
  assert.deepEqual(shellProblems("lock.rs", 'crate::session_cookie::provide(&cm);\ncrate::native_bridge::register(&cm, "lock", &origins, |m| {});\ncrate::native_bridge::register(&cm, "backdrops", &origins, |m| {});\nlet v = WebView::builder();\ncrate::bridge_policy::lock_to_first_party(&v);'), []);
  assert.equal(shellProblems("web_app.rs", "crate::session_cookie::provide(&cm);\nWebView::builder()").length, 1);
  assert.equal(shellProblems("new_view.rs", "WebView::builder().build()").length, 2, "neither listed nor kept on its own pages");
  assert.equal(shellProblems("toplevel.rs", 'let listener = TcpListener::bind("127.0.0.1:7081").await;').length, 1, "a network port");
  assert.deepEqual(shellProblems("new_view.rs", "#[cfg(test)]\nmod tests {\n    fn a() { WebView::new(); }\n}\n"), []);
  assert.equal(shellProblems("new_view.rs", "let v: WebView = glib::Object::new();").length, 1);
  assert.equal(shellProblems("new_view.rs", 'let v = glib::Object::builder::<WebView>().build();').length, 1);
  const lock = 'WebView::builder(); bridge_policy::lock_to_first_party(&v); native_bridge::register(&cm, "lock", &origins, on);';
  assert.equal(shellProblems("lock.rs", `${lock} native_bridge::register(&cm, "files", &origins, on);`).length, 1);
  assert.equal(shellProblems("new_view.rs", "native_bridge::register(&cm, NAME, &origins, on);").length, 1);
  assert.equal(shellProblems("overlay.rs", lock.replace(/lock"/u, `overlay"`).replace("bridge_policy::lock_to_first_party(&v); ", "")).length, 1, "a view that may go anywhere");
  const channels = ["tls_bypass", "network_action", "retain_tab", "web_content", "tab_edited", "password_manager", "browser"].map((name) => `${name === "browser" ? `native_bridge::register(cm, "${name}", &origins, on);` : `cm.register_script_message_handler("${name}", Some(PAGE_WORLD));`}\n`).join("");
  const tab = `${channels}WebView::builder();\nview.connect_decide_policy(move |v, d, t| { match tab_answer(&uri) { _ => {} } });\n`;
  assert.deepEqual(shellProblems("browser.rs", `${tab}view.load_uri(address);`), []);
  assert.equal(shellProblems("browser.rs", `${tab}view.load_uri(&from_page);`).length, 1);
  assert.equal(shellProblems("browser.rs", `${channels}WebView::builder();`).length, 1);
});

test("no page's own script world holds a channel into the shell", () => {
  const view = "WebView::builder(); bridge_policy::lock_to_first_party(&v); ";
  assert.equal(shellProblems("overlay.rs", `${view}cm.register_script_message_handler("overlay", None);`).length, 1);
  assert.equal(shellProblems("overlay.rs", `${view}cm.register_script_message_handler("overlay", Some(WORLD));`).length, 1, "only through the relay, which checks the document");
  assert.equal(shellProblems("native_bridge.rs", "content_manager.register_script_message_handler(name, None);").length, 1);
  assert.deepEqual(shellProblems("native_bridge.rs", "content_manager.register_script_message_handler(name, Some(WORLD));"), []);
});

test("every action of the desktop channel has its senders", () => {
  const handler = (arms, lookup = "    if !crate::bridge_policy::allows(sender, &data) { return; }\n") => `\nfn handle_desktop_message(\n) {\n${lookup}    match action {\n${arms.map((arm) => `        ${arm} => {\n        }\n`).join("")}    }\n}\n`;
  const policy = '    action("a", &[Desktop], false),\n    action("b", &[Desktop], false),\n';
  assert.deepEqual(actionProblems(handler(['"a" | "b"']), policy), []);
  assert.equal(actionProblems(handler(['"a" | "b"', '"c"']), policy).length, 1);
  assert.equal(actionProblems(handler(['"a"']), policy).length, 1);
  assert.equal(actionProblems(handler(['"a" | "b"'], ""), policy).length, 1);
});

test("a value enters a page or a script through page_text.rs", () => {
  const call = (line) => pageTextProblems("new.rs", `fn f() {\n    ${line}\n}\n`);
  assert.deepEqual(call('let detail = crate::page_text::js(&json!({ "a": name }));\n    format!("window.go({detail});")'), []);
  assert.deepEqual(call('format!("window.go({}, {n});", page_text::js(&a), n = page_text::js(&b))'), []);
  assert.deepEqual(call('format!(r#"<p title="{}">{{x}}</p>"#, crate::page_text::html(title))'), []);
  assert.deepEqual(call('format!("failed: {}", error)'), [], "not a page");
  assert.equal(call('let detail = json!({ "a": name });\n    format!("window.go({detail});")').length, 1);
  assert.equal(call("format!(\"window.go('{}');\", name)").length, 1);
  assert.equal(call('format!(r#"<style>:root {{ --bg: {bg}; }}</style>"#, bg = theme.bg)').length, 1);
  assert.equal(call('format!("<b>{0}</b><i>{1}</i>", page_text::html(a), b)').length, 1);
});

test("a frame that runs scripts is reviewed and never has our origin", () => {
  assert.deepEqual(frameProblems("ExtensionFrame.js", 'frame.setAttribute("sandbox", "allow-scripts");'), []);
  assert.deepEqual(frameProblems("Mail.js", '<iframe sandbox="allow-same-origin">'), []);
  assert.equal(frameProblems("New.js", 'frame.setAttribute("sandbox", "allow-scripts");').length, 1);
  assert.equal(frameProblems("ExtensionFrame.js", '<iframe sandbox="allow-scripts allow-same-origin">').length, 1);
});

test("the gateway's own paths are listed, and listeners answer only for their names", async () => {
  assert.deepEqual(gatewayProblems('if (url.pathname === "/healthz" || url.pathname.startsWith("/api/blobs/")) {}'), []);
  for (const branch of ['url.pathname === "/new"', 'url.pathname.startsWith("/api/new/")', 'url.pathname.endsWith(".zip")', '/^\\/new\\/(.+)$/u.exec(url.pathname)', "NEW_ROUTE.exec(url.pathname)", "url.pathname === NEW_PATH"]) {
    assert.equal(gatewayProblems(`if (${branch}) {}`).length, 1, branch);
  }
  assert.deepEqual(listenerProblems("s.js", "http.createServer((req, res) => {\n  if (refuseOtherHosts(req, res)) return;\n});"), []);
  assert.equal(listenerProblems("s.js", "http.createServer((req, res) => {\n  res.end();\n});").length, 1);
  const listens = (name, source) => listenerProblems(name, source).length;
  assert.equal(listens("a.py", 'server = HTTPServer(("0.0.0.0", port), Handler)'), 1);
  assert.equal(listens("a.py", "server = SignalingServer(path, Handler)\nlistener.bind(str(path))"), 0);
  assert.equal(listens("a.rs", 'TcpListener::bind(("127.0.0.1", port))'), 1);
  assert.equal(listens("a.rs", "UnixListener::bind(path)\n#[cfg(test)]\nmod tests { TcpListener::bind(x) }"), 0);
  assert.equal(listens("a.js", "Bun.serve({ port, fetch })"), 1);
  assert.equal(listens("a.js", "Bun.serve({\n unix: path, fetch })\nserver.listen(this.socketPath);"), 0);
  assert.equal(listens("a.js", 'net.createServer(f).listen(Number(port), "127.0.0.1")'), 1);
  const { ACCESS: enforced } = await import("../../subsystems/web-runtime/apps/user-session-server/src/shared/inert-files.js");
  assert.deepEqual(ACCESS, enforced, "the gate and the session server know the same callers");
});

test("the gateway opens files of the system only", () => {
  for (const good of ['new AssetServer({ root: "/usr/share/appmage/x" })', 'Bun.file("/usr/share/appmage/logo.png")']) assert.deepEqual(gatewayOpenProblems("GatewayServer.js", good), [], good);
  for (const bad of ["new AssetServer({ root })", "new AssetServer({ root, ownerUid: uid })", "new AssetServer({ root: await this.appFileRoot(app, caller), index: page })", "Bun.file(name)", "await readFile(place)"]) assert.equal(gatewayOpenProblems("GatewayServer.js", bad).length, 1, bad);
});

test("only the account tools touch a stored password hash", () => {
  for (const bad of ['open("/etc/shadow")', '["openssl", "passwd", "-6"]', 'record["privileged"]["hashedPassword"]', "crypt.crypt(password, stored)"]) assert.equal(passwordProblems("x.py", bad).length, 1, bad);
  assert.deepEqual(passwordProblems("x.py", "# /etc/shadow is PAM's\nrun([HELPER, user], password)"), []);
  assert.deepEqual(passwordProblems("mkosi.extra/usr/lib/appmage/appmage_dbus_server/users.py", "hashedPassword"), []);
});

test("a page listens only for events that something sends", () => {
  const sent = new Set(sentEvents('this.io()?.emit("mail-changed", {});\n// events: a, b\nio.emit(topic);\nthis._broadcast("c", {});'));
  assert.deepEqual([...sent], ["mail-changed", "c", "a", "b"]);
  for (const good of ['socket.on("mail-changed", f);', 'socket?.on?.("a", f);', 'socket.on("connect", f);', 'listen("own-bus", f);', 'const listen = (event, f) => socket.on(event, f);\nlisten("b", f);']) assert.deepEqual(unheardProblems("C.js", good, sent), [], good);
  for (const bad of ['socket.on("accounts-changed", f);', 'this._socket?.on?.("gone", f);', 'const listen = (event, f) => { socket.on(event, f); };\nlisten("accounts-changed", f);']) assert.equal(unheardProblems("C.js", bad, sent).length, 1, bad);
});

test("an event has a declared audience, sent or accepted", () => {
  const topics = { "mail-changed": {}, "reload-login": {} };
  for (const good of ['this.appServer?.io?.emit("mail-changed", {});', '// events: mail-changed, reload-login\nio.emit(topic, {});', 'this._broadcast("mail-changed", {});']) assert.deepEqual(eventProblems("S.js", good, topics), [], good);
  for (const bad of ['io.emit("new-event", {});', 'this.appServer.io.to(`userId:${id}`).emit("new-event", {});', 'socket?.emit("new-event");', "io.emit(topic, {});", "io.emit(`reload-${target}`);",
    "// events: new-event\nio.emit(topic, {});", 'this._emit("new-event", {});', 'this.appServer.getEventManager().emit("new-event");',
    'this.appServer?.broadcast?.(name, {});']) assert.equal(eventProblems("S.js", bad, topics).length, 1, bad);
  const table = (rows) => `export const INBOUND_EVENTS = Object.freeze({\n${rows}\n});`;
  assert.deepEqual(inboundProblems(table('  "a": { audience: PERSON_ONLY },\n  // why\n  "b": { audience: WITH_LOGIN, schema: b },')), []);
  assert.equal(inboundProblems(table('  "a": { audience: PERSON_ONLY },\n  "b": { schema: b },')).length, 1);
});

test("a method opened to the login screen is found", () => {
  const source = 'export default class ARpc {\n  @rpcMethod({ permission: "system-only",\n    schema: z.object({}) })\n  async one() {\n  }\n  @rpcMethod({ permission: "system-only", loginScreen: true })\n  async two({ a }) {\n  }\n}';
  assert.deepEqual(loginMethods(source), ["ARpc.two"]);
});

test("a command that opens files is deployed by just sync", () => {
  const sync = "for file in appmage-terminal appmage-draw; do\n";
  assert.deepEqual(wrapperProblems(["appmage-draw"], sync), []);
  assert.equal(wrapperProblems(["appmage-draw", "appmage-office"], sync).length, 1);
});
