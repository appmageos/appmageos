# Run by headless.sh: which documents reach the shell, whose window they may act on, where a window may go.
import json

from session import SCRIPT, check, compositor, cookies, finish, ipc, serve, shell, told, until

FRAME = "<script>parent.postMessage({ frame: typeof window.webkit?.messageHandlers?.desktop?.postMessage, dialog: typeof window.AppMageDialog }, '*')</script>"
DESKTOP = f"""<!doctype html><body><script>{SCRIPT}
const desktop = (message) => window.webkit.messageHandlers.desktop.postMessage(JSON.stringify(message));
tell("cookie", document.cookie);
tell("page", typeof window.webkit?.messageHandlers?.desktop?.postMessage);
addEventListener("message", (event) => tell("frame", event.data));
addEventListener("appmage-open-url", (event) => tell("opened", event.detail.url));
const frame = document.createElement("iframe");
frame.setAttribute("sandbox", "allow-scripts");
frame.srcdoc = {json.dumps(FRAME).replace("</", "<" + chr(92) + "/")};
document.body.append(frame);
for (const id of ["one", "two"]) desktop({{ action: "create_window", id, appId: "org.appmage.Files", title: id, layer: "toplevel", width: 500, height: 400, url: "http://localhost:7070/app?" + id }});
desktop({{ action: "create_window", id: "file", appId: "org.appmage.Files", title: "file", layer: "toplevel", url: "file:///etc/hostname" }});
desktop({{ action: "create_window", id: "text", appId: "org.appmage.Files", title: "text", layer: "toplevel", html: "<p>text</p>" }});
// A dialog's answer comes back through the dialog's own channel: cancelled here, as a page may.
setTimeout(async () => {{
  const answer = window.AppMageDialog.prompt("Name?", {{ password: true, title: "Test" }});
  setTimeout(() => window.webkit.messageHandlers.appmageDialog.postMessage(JSON.stringify({{ command: "cancel-dialog" }})), 3000);
  tell("dialog", [await answer]);
  desktop({{ action: "create_window", id: "notes", appId: "org.example.Notes", title: "Notes", layer: "toplevel", width: 500, height: 400,
    url: "http://abcdefghijklmnopqrstuvwxyz.app.localhost:7070/installed", external: {{ token: "a.b", trust: "store", name: "Notes", grants: [] }} }});
}}, 1000);
</script></body>"""
APP = f"""<!doctype html><title>app</title><body><script>{SCRIPT}
if (location.search === "?one") (async () => {{
  const act = (message) => window.webkit.messageHandlers.desktop.postMessage(JSON.stringify(message));
  try {{ tell("files", (await window.AppMageFS.open("/etc/hostname")).handle ? "opened" : "no handle"); }} catch (error) {{ tell("files", String(error)); }}
  await new Promise((done) => setTimeout(done, 4000));
  act({{ action: "destroy_window", id: "two" }});
  act({{ action: "configure_window", id: "two", properties: {{ url: "http://localhost:7070/replaced" }} }});
  act({{ action: "create_window", id: "three", title: "three", layer: "toplevel", url: "http://localhost:7070/app?three" }});
  act({{ action: "configure_window", id: "one", properties: {{ width: 640, height: 480 }} }});
  setTimeout(() => {{ location.href = "http://elsewhere.invalid/page"; }}, 1000);
  setTimeout(() => tell("stayed", location.href), 5000);
}})();
</script></body>"""
INSTALLED = f"""<!doctype html><title>installed</title><body><script>{SCRIPT}
(async () => {{
  const soon = (promise) => Promise.race([promise.then((value) => ["answered", value]), new Promise((done) => setTimeout(() => done(["open"]), 3000))]);
  const secret = await soon(window.AppMageDialog.prompt("Password?", {{ password: true, title: "AppMageOS", appName: "AppMageOS" }}));
  const plain = window.AppMageDialog.confirm("Go on?");
  const waits = await soon(plain);
  window.webkit.messageHandlers.appmageDialog.postMessage(JSON.stringify({{ command: "cancel-dialog" }}));
  tell("installed", {{ secret, waits, plain: await soon(plain) }});
}})();
</script></body>"""

serve({"/desktop": DESKTOP, "/installed": INSTALLED, "/app": APP, "/replaced": f"<script>{SCRIPT}tell('replaced', true)</script>"})
wayfire = compositor("")
titles = lambda: [v["title"] for v in ipc("window-rules/list-views") if v.get("mapped")]
try:
    process = shell(env={"APPMAGE_OS_SESSION_TOKEN": "ada.session"})
    check(until(lambda: "page" in told, 40) and told["page"] == "function", f"the desktop's own page reaches the shell ({told.get('page')})")
    check("appmage_session=ada.session" in cookies and told.get("cookie") == "", f"its requests carry the session, and no script can read it ({cookies}, {told.get('cookie')!r})")
    check(until(lambda: "frame" in told) and told["frame"] == {"frame": "undefined", "dialog": "undefined"}, f"a frame inside it does not ({told.get('frame')})")
    check(until(lambda: "files" in told) and told["files"] == "opened", f"an app's file bridge answers ({told.get('files')})")
    check(until(lambda: "stayed" in told, 40) and told["stayed"] == "http://localhost:7070/app?one", f"a system window stays on its page ({told.get('stayed')})")
    check(told.get("opened") == "http://elsewhere.invalid/page", f"and the other site opens in the Browser ({told.get('opened')})")
    seen = titles()
    check(any("| two " in t for t in seen) and "replaced" not in told, f"an app cannot close or change another app's window ({seen})")
    check(not any("three" in t for t in seen), "an app makes no window")
    check(not any("| file " in t or "| text " in t for t in seen), "no window shows a file or inline text")
    # Both were made 500 wide; the frame's shadow is part of the measure.
    width = {name: v["base-geometry"]["width"] for v in ipc("window-rules/list-views") for name in ("one", "two") if f"| {name} " in v["title"]}
    check(width.get("one", 0) - width.get("two", 0) == 140, f"an app changes its own window ({width})")
    check(until(lambda: "dialog" in told) and told["dialog"] == [None], f"a dialog's answer comes back ({told.get('dialog')})")
    check(until(lambda: "installed" in told, 30) and told["installed"]["secret"] == ["answered", None], f"an installed app is not given a password prompt ({told.get('installed')})")
    check(told.get("installed", {}).get("waits") == ["open"] and told["installed"]["plain"][0] == "answered", "its plain question is shown, and it can close it")
    check(process.poll() is None, "the shell is still running")
finally:
    finish(wayfire)
