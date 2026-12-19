import assert from "node:assert/strict";
import { readFile, readdir, readlink } from "node:fs/promises";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";
import { excludedSites, resumeBatch, measure, clean, ownedProfile } from "./webkit-parity.mjs";
import { appendFile, lstat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const [uid, session, display, variant, limit, baseline] = process.argv.slice(2);
const appId = "org.appmage.Browser",
  exec = promisify(execFile);
const cli = async (args) => JSON.parse((await exec("os-cfg", [...args, "--uid", uid])).stdout);
const rpc = (id, params = {}) =>
  cli(["rpc", "call", id, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const listWindows = () => rpc("DesktopWindowRpc.listWindows");
const surfaces = () => cli(["ui", "surfaces", "--compact"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quote = JSON.stringify;
const rootCode = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsBrowserApp');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
async function ui(target, code) {
  const file = process.cwd() + "/eval.js";
  await Bun.write(file, code);
  return cli(["ui", "eval", file, "--surface", target]);
}
const windows = new Map();
async function chrome(win, code) {
  const row = windows.get(win);
  assert.ok(row);
  return ui(
    row.controllerInstanceId,
    rootCode +
      'if(new URLSearchParams(location.search).get("windowInstanceId")!==' +
      quote(win) +
      ')throw Error("wrong instance");' +
      code,
  );
}
function vanished(error) {
  if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  return null;
}
async function handles(id) {
  let count = 0;
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const dir = "/proc/" + pid;
    if (
      !/^(shell|WebKitNetworkPr|WebKitWebProces)$/.test(
        ((await readFile(dir + "/comm", "utf8").catch(vanished)) ?? "").trim(),
      )
    )
      continue;
    for (const fd of (await readdir(dir + "/fd").catch(vanished)) ?? []) {
      const target = await readlink(dir + "/fd/" + fd).catch(vanished);
      if (target?.includes("/appmage/browser/profiles/" + id + "/")) count++;
    }
  }
  return count;
}
async function released(id) {
  for (let t = 0; t < 480; t++) {
    const n = await handles(id);
    if (!n) {
      return;
    }
    await sleep(250);
  }
  throw Error("profile handles still open " + (await handles(id)));
}
async function close(win) {
  await closeOwnedAppFixture({ appId, windowInstanceId: win, listWindows, surfaces, rpc });
  windows.delete(win);
}
async function page(win, script) {
  const obj = await chrome(
    win,
    'return c.bus.request("evaluate_js",{tabId:c.activeTabId,script:' + quote(script) + "},5000)",
  );
  assert.ok(obj?.ok, "native evaluation");
  return obj.result;
}
async function launch(id, tag, incognito = false, url = "about:blank") {
  const result = await rpc("DesktopAppRegistryRpc.launchApp", {
    id: appId,
    startupIntent: "new",
    browserProfileId: id,
    incognito,
    url,
  });
  const win = result.windowInstanceId;
  assert.ok(win && !windows.has(win), "unique window");
  windows.set(win, null);
  for (let i = 0; i < 60; i++) {
    const row = (await surfaces()).find(
      (r) => r.appId === appId && r.windowInstanceId === win && r.readinessPhase === "ready",
    );
    if (row) {
      windows.set(win, row);
      break;
    }
    await sleep(150);
  }
  assert.ok(windows.get(win), "surface ready");
  const state = await chrome(
    win,
    "return {id:c.profileId,incognito:c.isIncognito,menu:c._profileMenu()?.children?.length||0}",
  );

  assert.equal(state.id, id);
  assert.equal(state.incognito, incognito);

  return win;
}
// The account's data home from the one resolver (user-home-persistence.md section 1b).
const base = (await exec("/usr/lib/appmage/appmage-user-dirs", [uid, "--get", "data"])).stdout.trim() + "/appmage/browser/profiles/";
async function prune() {
  const journal = await readFile("owned.jsonl", "utf8").catch(vanished);
  if (!journal) return;
  for (const line of journal.trimEnd().split("\n")) {
    const record = JSON.parse(line);
    const { id, name } = record;
    assert.ok(ownedProfile(record, name, 0), "invalid profile record");
    const stat = await lstat(base + id).catch(vanished);
    if (!stat) continue;
    assert.ok(stat.isDirectory() && stat.uid === Number(uid));
    await idle();
    await released(id);
    try {
      const win = await launch("default", "cleanup", true);
      const key = "appmage.browser.profileName." + id;
      const registered = await chrome(win, "return localStorage.getItem(" + quote(key) + ")");
      assert.ok(ownedProfile(record, registered, await handles(id)));
      assert.equal(
        await chrome(
          win,
          `
        if (localStorage.getItem(${quote(key)}) !== ${quote(name)}) return false;
        for(const k of Object.keys(localStorage))
          if(k.startsWith(${quote("appmage.browser.profiles." + id + ".")})) localStorage.removeItem(k);
        localStorage.removeItem(${quote(key)});
        return !c.profiles.list().some(p=>p.id===${quote(id)})`,
        ),
        true,
      );
      await close(win);
      await idle();
      assert.equal(await handles(id), 0);
      await exec("runuser", [
        "-u",
        user,
        "--",
        "python3",
        "-c",
        "import os,sys,shutil; root=sys.argv[1]; assert os.path.realpath(root)==root and shutil.rmtree.avoids_symlink_attacks; shutil.rmtree(root)",
        base + id,
      ]);
    } finally {
      for (const win of [...windows.keys()].reverse()) await close(win);
    }
  }
}
async function browser(site) {
  const name = "Bench-" + crypto.randomUUID(),
    out = [];
  let id;
  try {
    const first = await launch("default", "bootstrap", true);
    id = await chrome(first, "return c.profiles.create(" + quote(name) + ")");
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    await appendFile("owned.jsonl", quote({ name, id }) + "\n", { mode: 0o600 });
    assert.equal(
      await lstat(base + id).catch((e) => {
        if (e.code !== "ENOENT") throw e;
        return null;
      }),
      null,
    );
    await close(first);
    const win = await launch(id, "pair", false, "about:blank");
    const active = await chrome(win, "return c.activeTabId");
    assert.ok(active);
    const navigate = (url) =>
      chrome(
        win,
        "if(c.activeTabId!==" +
          quote(active) +
          ')throw Error("tab changed");c.bus.navigate(c.activeTabId,' +
          quote(url) +
          ");return true",
      );
    for (let i = 0; i < 2; i++) {
      await page(win, 'location.href="about:blank";true').catch(() => {});
      let blank = false;
      for (let j = 0; j < 50 && !blank; j++) {
        await sleep(100);
        blank = await page(win, 'location.href==="about:blank" && document.readyState==="complete"').catch(
          () => false,
        );
      }
      assert.ok(blank, "blank precondition");
      if (!i) await sleep(2000);
      await navigate(site);
      let row = null;
      const until = Date.now() + 20000;
      while (Date.now() < until) {
        await sleep(250);
        const sample = await page(win, measure).catch(() => null);
        if (sample?.load) {
          await sleep(1500);
          row = clean(await page(win, measure).catch(() => null));
          break;
        }
      }
      out.push(row);
      if (!row || row.blocked) break;
    }

    await close(win);
    return out;
  } finally {
    for (const win of [...windows.keys()].reverse()) await close(win);
  }
}
async function reference(site) {
  const proc = spawn("runuser", [
    "-u",
    user,
    "--",
    "env",
    "XDG_RUNTIME_DIR=/run/user/" + uid,
    "WAYLAND_DISPLAY=" + display,
    "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/" + uid + "/bus",
    "python3",
    "webkit-parity.py",
    site,
    baseline,
  ]);
  let data = "";
  proc.stdout.on("data", (d) => {
    data += d;
  });
  proc.stderr.pipe(process.stderr);
  const done = new Promise((resolve) => proc.on("close", resolve));
  proc.stdin.end(measure);
  assert.equal(await done, 0);
  return JSON.parse(data).map(clean);
}
assert.match(uid, /^[1-9][0-9]*$/);
assert.match(session, /^[a-zA-Z0-9]+$/);
assert.match(display, /^wayland-[0-9]+$/);
const user = (await exec("id", ["-nu", uid])).stdout.trim();
assert.equal((await exec("loginctl", ["show-session", session, "-p", "User", "--value"])).stdout.trim(), uid);
async function idle() {
  assert.equal((await exec("powerprofilesctl", ["get"])).stdout.trim(), "balanced");
  assert.equal(
    (await exec("loginctl", ["show-seat", "seat0", "-p", "ActiveSession", "--value"])).stdout.trim(),
    session,
  );
  for (const rows of [await surfaces(), await listWindows()])
    assert.ok(!rows.some((r) => [r.appId, r.nativeAppId].includes(appId)), "foreign Browser");
}
const start = Number(variant);
assert.ok(["chrome", "chromium"].includes(baseline));
const output = baseline + ".jsonl";
if (variant === "gpu") {
  await idle();
  const win = await launch("default", "gpu", true);
  try {
    await chrome(win, 'c.bus.navigate(c.activeTabId,"webkit://gpu");return true');
    let info;
    for (let i = 0; i < 30 && !info; i++) {
      await sleep(250);
      info = await page(win, `location.protocol==="webkit:" && location.hostname==="gpu" &&
        document.readyState==="complete" && document.body?.innerText ?
        {dpr:devicePixelRatio, rows:Array.from(document.querySelectorAll("tr"),
          tr=>tr.innerText.replace(/\\s+/g, " ")).filter(line=>
          /painting|raster|renderer|accelerat|skia|dmabuf|composit|gl version|gpu thread/i.test(line)).
          map(line=>line.slice(0,160)).slice(0,40)} : null`).catch(() => null);
    }
    assert.ok(info?.rows?.length, "no GPU diagnostics");
    const threads = [];
    for (const pid of await readdir("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      const dir = "/proc/" + pid;
      if (!(await readFile(dir + "/cgroup", "utf8").catch(vanished))?.includes("/appmage-browser.service")) continue;
      const names = [];
      for (const tid of (await readdir(dir + "/task").catch(vanished)) ?? []) {
        const name = (await readFile(dir + "/task/" + tid + "/comm", "utf8").catch(vanished))?.trim();
        if (name && /paint|skia|render|composit/i.test(name)) names.push(name);
      }
      if (names.length) threads.push({ pid, names });
    }
    process.stdout.write(quote({ info, threads }) + "\n");
  } finally {
    await close(win);
  }
  process.exit(0);
}
if (variant === "cleanup") {
  await prune();
  process.exit(0);
}
const journal = await readFile(output, "utf8");
const trials = resumeBatch(journal, start, Number(limit), baseline);
const excluded = excludedSites(journal.trim() ? journal.trim().split("\n").map(JSON.parse) : []);
for (let i = start; i < Number(limit); i++) {
  if (await Bun.file("pause").exists()) break;
  await idle();
  const { site, engine, round } = trials[i - start];
  const samples = excluded.has(site) ? [] : await (engine === "browser" ? browser : reference)(site);
  const row = { i, engine, site, round, cold: samples[0] ?? null, warm: samples[1] ?? null };
  if (excludedSites([row]).size) excluded.add(site);
  await appendFile(output, quote(row) + "\n", { mode: 0o600 });
  process.stdout.write(
    quote([
      i,
      engine,
      ...samples.map((x) => (x ? [x.load, x.fcp, x.lcp, x.w, x.h, x.proto, x.blocked] : null)),
    ]) + "\n",
  );
  if (samples.some((x) => x && (x.w !== 1198 || x.h !== 685))) throw Error("viewport mismatch");
}
