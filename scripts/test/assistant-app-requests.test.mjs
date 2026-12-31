// The apps' own requests to the Assistant are complete and well formed, and the runner's rules hold:
// the named command ran, and nothing was done while its question was still open.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function python(file, code) {
  const load = "import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location('m', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n";
  const out = spawnSync("python3", ["-I", "-c", load + code, path.join(here, file)], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

test("every app's requests are complete, and name what exists", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "requests-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, "all.json");
  const joined = spawnSync("python3", [path.join(here, "assistant-app-requests.py"), "join", out, "all"], { encoding: "utf8" });
  assert.equal(joined.status, 0, joined.stderr);
  const checked = spawnSync("python3", [path.join(here, "assistant-task-corpus.py"), "--validate", out], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stdout);
});

test("a missing kind needs a reason, and the settings that are the same for all are not per app", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "requests-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tests = path.join(root, "subsystems/web-runtime/apps/one/tests");
  await mkdir(tests, { recursive: true });
  await writeFile(path.join(tests, "assistant-requests.json"), JSON.stringify({ appId: "x", without: { asks: "It changes nothing of the person's" }, cases: [{ id: "one.reads", say: "a", expect: "answer", reply: "b", approve: true }] }));
  const [corpus, problems] = python("assistant-app-requests.py", `print(json.dumps(m.join("all", ${JSON.stringify(root)})))`);
  assert.deepEqual(problems.map((line) => line.replace(/^one:?(one\.reads)?:? ?/u, "")), ["no request of the kind 'changes' and no reason in without.done", "no command", "approve is the same for all and set when joined"]);
  assert.deepEqual([corpus.cases[0].approve, corpus.cases[0].text, corpus.personsAccount], [false, true, true]);
});

test("a change made while its question is still open is noticed, and the named command must have run", () => {
  const result = python("assistant-task-corpus.py", `
state = {"kept": False}
m.check_all = lambda case, before=None: (state["kept"], None)
reply = {"type": "pendingApproval", "approval": {"formattedInput": "do app:one:one.clear"}}
early = m.question_shown(reply, {"expect": "asks"})
state["kept"] = True
right = m.question_shown(reply, {"expect": "asks"})
print(json.dumps([early["nothingDoneYet"], right["nothingDoneYet"], m.ran_command("one\\\\.clear", [], [right]), m.ran_command("one\\\\.clear", ["docs show"], [])]))`);
  assert.deepEqual(result, [false, true, true, false]);
});

test("the cost counts tokens not from the cache at the dearer price, and says how many requests it could measure", () => {
  const artifact = { cases: [{ tokens: { promptTokens: 1_000_000, cachedTokens: 400_000, completionTokens: 100_000 } }, { tokens: null }] };
  const cost = python("assistant-app-requests.py", `print(json.dumps(m.cost(json.loads(${JSON.stringify(JSON.stringify(artifact))}))))`);
  assert.deepEqual([cost.requests, cost.measured, cost.dollars], [2, 1, 0.129]);
});

test("an app's state and commands are reached through its exact controller, never by a script in its page", () => {
  const result = python("assistant-task-corpus.py", `
calls = []
class Done:
    stderr = ""
    def __init__(self, value): self.stdout = json.dumps(value)
def run(args, **_):
    calls.append(args[2])
    if args[2] == "resolve": return Done({"appId": "a", "controllerInstanceId": "c1", "generation": 1, "surface": "app:a"})
    return Done({"ok": True, "results": [{"ok": True, "value": {"result": {"value": {"tabs": [1, 2]}}}}]})
m.subprocess.run = run
found = [m.check({"app": "a", "state": "a.state", "path": "tabs", "count>": n})[0] for n in (1, 2)]
m.subprocess.run = lambda args, **_: Done({"ok": False, "error": "no such window"})
print(json.dumps([found, sorted(set(calls)), m.check({"app": "a", "state": "a.state", "path": "tabs", "count>": 1})[0]]))`);
  assert.deepEqual(result, [[true, false], ["resolve", "semantic"], false]);
});

test("on an installed image a page gets a tab of its own, and only what the case made is undone", () => {
  const result = python("assistant-task-corpus.py", `
import types
m.HOME = "/home/test"; m.time = types.SimpleNamespace(time=m.time.time, sleep=lambda s: None)
m.ui_eval = lambda *a: (_ for _ in ()).throw(AssertionError("a script in the page"))
m.window_of = lambda app: {"id": 1}
m.live_note = lambda note: notes.append(note)
notes, calls, tabs, loading = [], [], [{"id": "own", "url": "https://example.org/"}], [2]
class Done:
    stderr = ""
    def __init__(self, value): self.stdout = json.dumps(value)
def run(args, **_):
    if args[2] == "resolve": return Done({"appId": "b", "controllerInstanceId": "c1", "generation": 1, "surface": "app:b"})
    command, value = args[5], json.loads(args[7])
    if command == "app.state.read":
        front = tabs[-1]
        return Done({"results": [{"ok": True, "value": {"result": {"value": {"tabs": tabs} if value["id"] == "browser.tabs" else {"activeTabUrl": front["url"], "activeTabLoading": False}}}}]})
    if loading[0]: loading[0] -= 1; return Done({"results": [{"ok": False, "error": "App command is not actionable: " + command}]})
    calls.append([command, value])
    if command == "browser.tab.new": tabs.append({"id": "test", "url": value["url"]})
    if command == "browser.tab.close": tabs[:] = [t for t in tabs if t["id"] != value["tabId"]]
    if command == "browser.history.remove": return Done({"results": [{"ok": False, "error": "This page is not in the history"}]})
    return Done({"results": [{"ok": True, "value": {"result": {}}}]})
m.subprocess.run = run
m.rpc = lambda method, params=None, timeout_ms=0: calls.append([method, params])
url = "file://$HOME/a.html"
m.run_setup({"browse": url, "newTab": True})
m.run_cleanup([{"each": {"app": "b", "state": "browser.tabs", "path": "tabs", "find": {"url": url}}, "app": "b", "command": "browser.tab.close", "value": {"tabId": "$id"}},
  {"app": "b", "command": "browser.history.remove", "value": {"url": url}}, {"remove": "$HOME/Documents/AppMageTest"}])
print(json.dumps([[t["id"] for t in tabs], calls[0], [c[0] for c in calls], len(notes)]))`);
  assert.deepEqual(result, [["own"], ["browser.tab.new", { url: "file:///home/test/a.html" }], ["browser.tab.new", "browser.tab.close", "browser.history.remove", "FileManagerRpc.deletePaths"], 1]);
});

// The whole run against a made-up machine: its answers come from `world`, and what the run changed stays there.
const MACHINE = `
import copy, os, types, io, contextlib
from collections import namedtuple
def machine(root, cases, on_chat, **change):
    w = {"seat": 1000, "windows": [], "calls": [], "chats": 0, "approved": 0, "mode": "assisted", "saved": [], "rules": [], "paths": [],
         "settings": {}, "app": {"history": ["mine"]}, "volume": 40, "threads": []}
    w.update(change)
    os.makedirs(os.path.join(root, "ai-agent"), exist_ok=True)
    json.dump({"rules": w["saved"]}, open(os.path.join(root, "ai-agent/persistent-approvals.json"), "w"))
    default = {"id": "default", "name": "Default", "builtIn": True, "rules": [], "riskDefaults": {"read": "allow", "outward": "ask"}, "fallback": {}}
    def answer(method, params, timeout_ms=0):
        name = method.split(".")[1]; p = params if params is not None else {}
        w["calls"].append(name)
        if name in w.get("refuses", []): return {"error": "not now"}
        if name == "listWindows": return copy.deepcopy(w["windows"])
        if name == "listPermissionProfiles": return {"defaultId": "default", "profiles": [default]}
        if name == "getThreadPermissionState": return {"profile": {**default, "rules": w["rules"]}, "mode": w["mode"]}
        if name in ("getThreadPermissionPolicy", "getGlobalPermissionPolicy"):
            policy = {"shell": "approval", "osCfg": "approval", "avatarControl": "auto"}
            return {"effective": policy} if name.startswith("getThread") else policy
        if name == "setThreadModel": return {"backendId": p["backendId"]}
        if name == "setThreadFlag": return {"success": True}
        if name == "getActiveTurnStatus": return {"status": "idle"}
        if name == "listSubAgents": return {"agents": []}
        if name == "getSettings": return copy.deepcopy(w["settings"].get(p["name"], {"as": "it was"}))
        if name == "saveSettings": w["settings"][p["name"]] = p["settings"]; return {}
        if name == "getAppState": return {"ok": True, "enabled": True, "state": copy.deepcopy(w["app"])}
        if name == "setAppState": w["app"] = copy.deepcopy(p["state"]); return {"ok": True}
        if name == "setSystemControl":
            if p["type"] == "volume": w["volume"] = p["value"]
            return {}
        if name == "deletePaths": w["paths"] += p["paths"]; return {}
        if name == "performAction":
            w["windows"] = [x for x in w["windows"] if str(x["id"]) != str(p.get("windowId", p.get("id")))]; return {}
        if name == "resumeToolApproval": w["approved"] += bool(p["approved"]); return {"message": {"content": "ok"}}
        if name == "chat": w["chats"] += 1; return on_chat(w, p)
        return {}
    if hasattr(m, "ask_rpc"): m.ask_rpc = answer
    else: m.rpc = lambda method, params=None, timeout_ms=0: answer(method, params)
    m.snapshot = lambda: {"theme": "light", "volume": w["volume"], "brightness": 50, "isMuted": False, "dnd": False, "focus": None, "pinned": [], "workspace": 1}
    m.nobody_uses_it = lambda seconds: w.update(watched=seconds)
    m.used = lambda: w.get("used", False)
    m.backends = lambda: [{"id": "cloud"}]
    m.measure_cli = lambda: None; m.pace_turns = lambda case: None; m.web_memory = lambda uid: {}
    m.wait_while_paused = lambda *a: None
    m.wait_until = lambda ok, seconds=0, *a, **k: ok()
    m.time = types.SimpleNamespace(**{**vars(m.time), "sleep": lambda s: None})
    m.pwd = types.SimpleNamespace(getpwuid=lambda uid: types.SimpleNamespace(pw_dir=root, pw_name="test"))
    def run(args, **_):
        out = types.SimpleNamespace(stdout="", stderr="", returncode=0)
        if args[0].endswith("appmage-user-dirs"): out.stdout = root
        if args[0] == "loginctl": out.stdout = "7" if args[1] == "show-seat" else ("yes" if w.get("locked") else "no") if "LockedHint" in args else str(w["seat"])
        return out
    m.subprocess = types.SimpleNamespace(run=run, SubprocessError=OSError)
    for name in ("UNDO", "LIVE", "PAUSE", "RETRY", "PENDING_CLEANUP"): setattr(m, name, os.path.join(root, name))
    exits = []
    registered = types.SimpleNamespace(register=lambda f: exits.append(f))
    import atexit; atexit.register = registered.register
    m.signal = types.SimpleNamespace(signal=lambda *a: None, SIGTERM=15, SIGHUP=1, SIGINT=2, SIG_IGN=1)
    spec = {"about": "", "profile": "text", "apps": ["calc"], "personsAccount": True, "stopOnCredit": True, "keepOpenApps": True, "cases": cases,
            "limits": {"requests": 80, "dollars": 0.25, "unmeasured": 0.01, "price": {"cacheWrite": 0.125, "cached": 0.01, "output": 0.5}}}
    path = os.path.join(root, "corpus.json"); json.dump(spec, open(path, "w"))
    m.sys = types.SimpleNamespace(**{**vars(sys), "argv": ["corpus", path, "1000", "cloud,haiku,low"]})
    out, w["ended"] = io.StringIO(), None
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
        try: m.main()
        except (SystemExit, KeyboardInterrupt) as error: w["ended"] = str(error)
        for f in reversed(exits): f()
    try: w["summary"] = json.loads(out.getvalue())["summary"]
    except ValueError: w["summary"] = None
    return w
def case(id="calc.a", **more): return {"id": id, "area": "calc", "say": "hello", "expect": "answer", "reply": "fine", "text": True, "approve": False, "keepApps": ["calc"], **more}
fine = lambda w, p: {"message": {"content": "fine"}, "tokenUsage": {"promptTokens": 1000, "cachedTokens": 0, "completionTokens": 10}}
`;

async function run(t, code) {
  const root = await mkdtemp(path.join(os.tmpdir(), "requests-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return python("assistant-task-corpus.py", `${MACHINE}\nroot = ${JSON.stringify(root)}\n${code}`);
}

test("a saved permission that would answer a question keeps the run from starting, and is named", async (t) => {
  for (const [change, named] of [
    [`saved=[{"toolName": "os", "pattern": "calc *", "action": "allow"}]`, /always allow.*os calc/u],
    [`rules=[{"kind": "command", "pattern": "calc.*", "action": "allow"}]`, /calc\.\*/u],
    [`mode="auto"`, /mode auto/u],
  ]) {
    const [chats, said] = await run(t, `w = machine(root, [case()], fine, ${change}); print(json.dumps([w["chats"], str(w["ended"]) + json.dumps(w["summary"])]))`);
    assert.equal(chats, 0, change);
    assert.match(said, named);
  }
});

test("no question is answered with yes, and an earlier turn isn't said at all", async (t) => {
  const asks = `lambda w, p: {"type": "pendingApproval", "approval": {"id": "q", "formattedInput": "do calc.clear"}}`;
  assert.deepEqual(await run(t, `w = machine(root, [case(expect="done", check={"rpc": "X.y", "expect": {}})], ${asks}); print(json.dumps([w["chats"], w["approved"], w["summary"]["passed"]]))`), [1, 0, 0]);
  const [, problems] = python("assistant-app-requests.py", `
import tempfile, os
root = tempfile.mkdtemp(); d = os.path.join(root, "subsystems/web-runtime/apps/one/tests"); os.makedirs(d)
json.dump({"appId": "x", "without": {"done": "none", "asks": "none"}, "cases": [{"id": "one.reads", "say": "a", "expect": "answer", "reply": "b", "command": "c", "otherwise": {"approve": True}}]}, open(os.path.join(d, "assistant-requests.json"), "w"))
result = m.join("all", root)
import shutil; shutil.rmtree(root)
print(json.dumps(result))`);
  assert.equal(problems.length, 1, problems.join("\n"));
});

test("whatever ends a run, settings, volume and what the app remembers are put back", async (t) => {
  const change = `w["settings"]["dock"] = {"as": "changed"}; w["app"] = {"history": ["test"]}; w["volume"] = 5`;
  for (const [what, end] of [
    ["the normal end", `return fine(w, p)`],
    ["no credit", `return {"message": {"content": "The account is out of credit"}}`],
    ["Ctrl+C", `raise KeyboardInterrupt()`],
    ["a stopped unit", `raise SystemExit(143)`],
    ["a failure", `raise RuntimeError("broke")`],
  ]) {
    const after = await run(t, `
def chat(w, p):
    ${change}
    ${end}
m.ALWAYS_KEEP = ["dock"]
try: w = machine(root, [case()], chat)
except RuntimeError: w = None
print(json.dumps(w and [w["settings"].get("dock"), w["app"], w["volume"], os.path.exists(m.UNDO) if hasattr(m, "UNDO") else False]))`);
    assert.deepEqual(after, [{ as: "it was" }, { history: ["mine"] }, 40, false], what);
  }
});

test("the OS's own sentence for a used-up plan ends the run", () => {
  assert.deepEqual(python("assistant-task-corpus.py", `
says = ["You've used this 5-hour window's AI. It's back at 11:14 PM.", "You've used this week's AI.", "You've used this month's AI.", "You used the AI five times this week."]
print(json.dumps([bool(m.OUT_OF_CREDIT.search(text)) for text in says]))`), [true, true, true, false]);
});

test("a killed run is put back at the next start, but never in another account", async (t) => {
  const left = `json.dump({"uid": UID_, "there": [], "own": [], "thread": "t", "cleanup": [], "settings": {"dock": {"as": "mine"}}, "appStates": {}, "desktop": m.snapshot(), "apps": ["calc"]}, open(os.path.join(root, "UNDO"), "w"))`;
  const code = (uid) => `m.snapshot = lambda: {"theme": "light", "volume": 40, "brightness": 50, "isMuted": False, "dnd": False, "focus": None, "pinned": [], "workspace": 1}
${left.replace("UID_", uid)}
m.ALWAYS_KEEP = ["dock"]
w = machine(root, [case()], fine); print(json.dumps([w["settings"].get("dock"), w["chats"], os.path.exists(m.UNDO)]))`;
  assert.deepEqual(await run(t, code("1000")), [{ as: "mine" }, 1, false]);
  // Another account's record stays for that account; nothing is asked meanwhile.
  const [dock, chats, kept] = await run(t, code("1001"));
  assert.deepEqual([dock ?? null, chats, kept], [null, 0, true]);
});

test("a folder that is already there stays, and a window of the person's is not closed", async (t) => {
  const result = await run(t, `
folder = os.path.join(root, "AppMageTest1"); os.makedirs(folder)
steps = {"setup": [{"tree": "$HOME/AppMageTest1", "files": {}}], "cleanup": [{"remove": "$HOME/AppMageTest1"}]}
w = machine(root, [case(**steps)], fine); there = [w["chats"], w["paths"]]
w = machine(root, [case()], fine, windows=[{"id": 1, "appId": "calc"}]); opened = [w["chats"], len(w["windows"])]
def chat(w, p): w["windows"].append({"id": 2, "appId": "calc"}); return fine(w, p)
w = machine(root, [case()], chat, windows=[{"id": 9, "appId": "notes"}]); own = [w["chats"], [x["id"] for x in w["windows"]]]
print(json.dumps([there, opened, own]))`);
  assert.deepEqual(result, [[0, []], [0, 1], [1, [9]]]);
});

test("each run has a test name of its own, everywhere in its requests", async () => {
  const [a, b] = python("assistant-app-requests.py", `print(json.dumps([json.dumps(m.join("all")[0]) for _ in range(2)]))`);
  const names = (text) => [...new Set(text.match(/AppMageTest\d*/gu))];
  assert.equal(names(a).length, 1);
  assert.match(names(a)[0], /^AppMageTest\d{6}$/u);
  assert.notDeepEqual(names(a), names(b));
});

test("the requests for single jobs may hold several of one kind", () => {
  assert.deepEqual(python("assistant-app-requests.py", `print(json.dumps(m.join("settings", jobs=[])[1]))`), []);
});

test("a request about what the app's stand-in made calls it by the stand-in's name", () => {
  const cases = python("assistant-app-requests.py", `print(json.dumps(m.join("machines", jobs=[])[0]["cases"]))`);
  const said = (job) => cases.find((one) => one.job === job).say;
  assert.equal(said("delete-component"), "delete AppMageTest machine");
  assert.equal(said("delete-blueprint"), "delete the blueprint AppMageTest plan");
  assert.match(said("create-box"), /AppMageTest\d{6}$/u);
});

test("nothing more is asked once somebody else is at the screen", async (t) => {
  const result = await run(t, `
def chat(w, p): w["seat"] = 1001; return fine(w, p)
w = machine(root, [case("calc.a"), case("calc.b")], chat); print(json.dumps([w["chats"], (w["summary"] or {}).get("notRun")]))`);
  assert.deepEqual(result, [1, ["calc.b"]]);
});

test("the run ends at its limits of requests and money", async (t) => {
  const result = await run(t, `
many = [case(f"calc.{n}") for n in range(90)]
dear = lambda w, p: {"message": {"content": "fine"}, "tokenUsage": {"promptTokens": 800000, "cachedTokens": 0, "completionTokens": 0}}
print(json.dumps([machine(root, many, fine)["chats"], machine(root, many, dear)["chats"]]))`);
  assert.deepEqual(result, [80, 3]);
});

test("the runner itself refuses a case that says an earlier turn, gives a yes or reaches the Assistant's own controls", async (t) => {
  for (const more of [`before=["do it"]`, `approve=True`, `otherwise={"approve": True}, onlyIf={"rpc": "X.y"}`,
    `setup=[{"rpc": "AiAgentRpc.resumeToolApproval", "params": {}}]`, `setup=[{"app": "org.appmage.Agent", "command": "agent.approve"}]`,
    `setup=[{"ui": "app:calc", "code": "return 1"}]`]) {
    const [chats, said] = await run(t, `w = machine(root, [case(**dict(${more}))], fine); print(json.dumps([w["chats"], str(w["ended"])]))`);
    assert.equal(chats, 0, more);
    assert.match(said, /Not started: not for a person's account: calc\.a/u, more);
  }
  const yes = await run(t, `
m.OWN = set()
try: m.rpc("AiAgentRpc.resumeToolApproval", {"approved": True}); print(json.dumps("answered"))
except m.Stopped: print(json.dumps("refused"))`);
  assert.equal(yes, "refused");
});

test("what could not be put back stays on record, ends the run and is named; the next start tries it again", async (t) => {
  const result = await run(t, `
m.ALWAYS_KEEP = ["dock"]
def chat(w, p): w["settings"]["dock"] = {"as": "changed"}; w["refuses"] = ["saveSettings"]; return fine(w, p)
first = machine(root, [case("calc.a"), case("calc.b")], chat)
kept = json.load(open(m.UNDO)) if os.path.exists(m.UNDO) else {}
second = machine(root, [case()], fine, settings=first["settings"], refuses=["saveSettings"])
still = os.path.exists(m.UNDO)
third = machine(root, [case()], fine, settings=first["settings"])
print(json.dumps([first["chats"], (first["summary"] or {}).get("notPutBack"), (first["summary"] or {}).get("ended"), kept.get("settings"), kept.get("cleanup"), second["chats"], second["ended"], still, third["chats"], third["settings"]["dock"], os.path.exists(m.UNDO)]))`);
  const [chats, named, ended, settings, cleanup, again, said, still, last, dock, record] = result;
  assert.equal(chats, 1, "nothing more was asked");
  assert.match(String(named), /settings dock: .*not now/u);
  assert.match(ended, /not everything could be put back/u);
  assert.deepEqual([settings, cleanup], [{ dock: { as: "it was" } }, []]);
  assert.equal(again, 0);
  assert.match(said, /Not started: an earlier run/u);
  assert.deepEqual([still, last, dock, record], [true, 1, { as: "it was" }, false]);
});

test("nothing starts or goes on once somebody uses mouse or keyboard, and a window that comes then isn't closed", async (t) => {
  const result = await run(t, `
def chat(w, p): w["used"] = True; w["windows"].append({"id": 5, "appId": "calc"}); return fine(w, p)
w = machine(root, [case("calc.a"), case("calc.b")], chat)
print(json.dumps([w.get("watched"), w["chats"], len(w["windows"])]))`);
  assert.deepEqual(result, [300, 1, 1]);
  const watched = python("assistant-task-corpus.py", `
import os
read, write = os.pipe(); os.set_blocking(read, False)
m.watch_inputs = lambda: m.INPUTS.append(read) or True
m.remote_session = lambda: False
m.nobody_uses_it(0.05); quiet = m.used()
os.write(write, b"x" * 24)
try: m.nobody_uses_it(5); said = ""
except m.Stopped as error: said = str(error)
print(json.dumps([quiet, said, m.used()]))`);
  assert.deepEqual(watched, [false, "somebody uses the mouse or keyboard, or is connected to the screen", true]);
  const connected = python("assistant-task-corpus.py", `
import subprocess, types
m.subprocess = types.SimpleNamespace(run=lambda *a, **k: subprocess.CompletedProcess(a, 0, "appmage-remote-media@7.service loaded active running A session\\n", ""))
print(json.dumps([m.used(), m.used()]))`);
  assert.deepEqual(connected, [true, true]);
});

test("what root runs and reads lies in the folder that only root can open", async () => {
  const paths = python("assistant-task-corpus.py", `print(json.dumps([m.LIVE, m.PAUSE, m.RETRY, m.UNDO]))`);
  for (const file of paths) assert.match(file, /^\/var\/lib\/assistant-task-corpus\//u);
  for (const name of ["assistant-task-corpus.sh", "assistant-task-corpus-control.sh"]) {
    const text = await readFile(path.join(here, "../just", name), "utf8");
    assert.doesNotMatch(text, /\/tmp\//u, name);
  }
});

test("the pointer of our own stand-ins isn't somebody at the computer, a real one is", () => {
  const opened = python("assistant-task-corpus.py", `
import io
def fake(name, *rest, **kw):
    return io.StringIO('N: Name="SYNA Touchpad"\\nH: Handlers=mouse1 event10\\n\\nN: Name="appmage-live-mouse"\\nH: Handlers=mouse2 event15\\n\\nN: Name="appmage-live-keyboard"\\nH: Handlers=sysrq kbd event14\\n\\nN: Name="AT keyboard"\\nH: Handlers=kbd event4\\n')
m.open = fake
opened = []
m.os.open = lambda path, flags: opened.append(path) or 0
m.watch_inputs(); print(json.dumps(opened))`);
  assert.deepEqual(opened, ["/dev/input/event10", "/dev/input/event4"]);
});

test("a run stops when the screen is locked, so that no answer counts as missed", async (t) => {
  const result = await run(t, `
w = machine(root, [case("calc.a")], fine, locked=True); before = w["chats"]
def chat(w, p): w["locked"] = True; return fine(w, p)
w = machine(root, [case("calc.a"), case("calc.b")], chat); print(json.dumps([before, w["chats"]]))`);
  assert.deepEqual(result, [0, 1]);
});
