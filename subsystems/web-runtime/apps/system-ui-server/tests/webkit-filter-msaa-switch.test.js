// WebKitGTK 2.54.3 draws CSS filters with 8x antialiasing into buffers of nine times the normal size: one click on
// our website froze a laptop for 4 to 15 seconds (2026-12-17). Every program of ours that hosts a WebKit page must
// start it with WEBKIT_SKIA_MSAA_SAMPLE_COUNT=0. The shell leaves it out only when the loaded engine is our 2.54.5 or
// newer, which carries 0015-webkit-msaa-canvas-only.patch.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { HeadlessDisplay } from "../src/server/helpers/HeadlessDisplay.js";

const ROOT = new URL("../../../../../", import.meta.url);
const read = path => readFile(new URL(path, ROOT), "utf8");
const SWITCH = "WEBKIT_SKIA_MSAA_SAMPLE_COUNT";

// Everything that opens a WebKit page, and where it gets the switch. A new one fails the first test until it is here.
const HOSTS = {
  "subsystems/web-runtime/shell/": "main() calls webkit_env::apply() first",
  "subsystems/web-runtime/experience-host/": "not built or installed: only its assets ship (build-os.sh)",
  "subsystems/web-runtime/apps/studio/src/server/render/overlay-render.py": "HeadlessDisplay.env()",
  "subsystems/web-runtime/apps/studio/src/server/render/parity-capture.py": "HeadlessDisplay.env()",
  "subsystems/web-runtime/apps/system-ui-server/src/server/creations/creation-render.py": "HeadlessDisplay.env()",
};

test("every program that opens a WebKit page is known here", () => {
  const files = execFileSync("git", ["grep", "-lE", "webkit6::|require_version\\(.WebKit", "--", "subsystems", "mkosi.extra", ":!*/tests/*"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n");
  const unknown = files.filter(file => !Object.keys(HOSTS).some(host => file.startsWith(host)));
  assert.deepEqual(unknown, [], "give it the switch, then add it to HOSTS");
  for (const host of Object.keys(HOSTS)) assert.ok(files.some(file => file.startsWith(host)), `${host} no longer opens a page`);
});

test("the shell sets it before anything else, in every mode", async () => {
  const main = await read("subsystems/web-runtime/shell/src/main.rs");
  assert.match(main, /\nfn main\(\) \{\n(?:\s*\/\/[^\n]*\n)*\s*webkit_env::apply\(\);/u);
  assert.match(await read("subsystems/web-runtime/shell/src/webkit_env.rs"), new RegExp(`\\("${SWITCH}", "0"\\)`, "u"));
  assert.match(await read("subsystems/web-runtime/shell/src/webkit_env.rs"), /CANVAS_ONLY_SINCE: Version = \(2, 54, 5\);[\s\S]*missing\(loaded_engine\(\),/u, "the loaded engine decides, never the build");
  assert.doesNotMatch(await read("scripts/build-os.sh"), /target\/release\/appmage-experience-host/u, "experience-host ships now: give it the switch");
});

test("the offline page renderers get it from their private display", async () => {
  assert.equal(new HeadlessDisplay({ runtimeDir: "/run/user/1000" }).env({})[SWITCH], "0");
  assert.match(await read("subsystems/web-runtime/apps/system-ui-server/src/server/creations/CreationRender.js"), /const envVars = display\.env\(\{\}\);/u);
  const studio = await read("subsystems/web-runtime/apps/studio/src/server/render/OfflineRenderer.js");
  assert.match(studio, new RegExp(`\\["XDG_RUNTIME_DIR", "WAYLAND_DISPLAY", "GDK_BACKEND", "${SWITCH}"\\]`, "u"), "the systemd-run path passes names one by one");
});
