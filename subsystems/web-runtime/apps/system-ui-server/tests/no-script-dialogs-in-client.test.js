// "Leave the account is showing WebKitGTK's default ask; that must be overridden
// with our OS dialogs or our in-app dialogs. We must handle this elsewhere too."
//
// First-party client code never calls window.alert/confirm/prompt: WebKitGTK shows them as its
// stock GTK dialog, and they block the page. Use the OS dialog instead, awaited:
//   - a DesktopComponentBase (every app shell, Settings panels' shell): this.confirmDialog(),
//     this.destructiveDialog(), this.promptDialog(), this.alertDialog();
//   - a plain helper class: appDialogs.confirm()/destructive()/prompt()/alert() from
//     "@appmage/app-sdk/component" (core/AppDialogs.js);
//   - an AppShell app (app-sdk/app-shell.js): this.ask()/this.askText() (in-window).
// The shell routes any that remain (and third-party apps') through the OS dialog too
// (bridge.rs route_script_dialogs), and core/ScriptDialogGuard.js logs each one, but neither is a
// reason to write one.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const WEB_RUNTIME = path.join(REPO_ROOT, "subsystems/web-runtime");
const SKIP = new Set(["node_modules", "vendor", "vendors", "tests", "test", "dist", "target", "smoke-tests", ".runtime", "sandbox"]);
const CALL = /(?<![\w$.])(?:(?:window|globalThis|self|top|parent)\s*\.\s*)?(alert|confirm|prompt)\s*\(/g;

/** Script-dialog calls in one file's source: [{ line, code }]. Comments and string text are ignored. */
export function findScriptDialogCalls(source) {
  const hits = [];
  let inBlock = false;
  source.split("\n").forEach((raw, index) => {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end < 0) return;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, "");
    const open = line.indexOf("/*");
    if (open >= 0) { inBlock = true; line = line.slice(0, open); }
    line = line
      .replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""')
      .replace(/`(?:\\.|[^`\\])*`/g, "``")
      .replace(/(^|[^:\\])\/\/.*$/, "$1");
    for (const match of line.matchAll(CALL)) {
      const before = line.slice(0, match.index);
      // A declaration (method, function, accessor), not a call.
      if (/(function\s*\*?\s*|async\s+|static\s+|get\s+|set\s+)$/.test(before)) continue;
      if (/^\s*$/.test(before) && /\)\s*\{\s*$/.test(line.slice(match.index))) continue;
      hits.push({ line: index + 1, code: raw.trim().slice(0, 160) });
    }
  });
  return hits;
}

function clientFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) clientFiles(full, out);
    else if (/\.m?js$/.test(entry.name) && !/\.(test|spec|min|transpiled)\./.test(entry.name) && full.split(path.sep).includes("client")) out.push(full);
  }
  return out;
}

test("the scanner finds script-dialog calls and ignores declarations, methods, comments and text", () => {
  const found = (code) => findScriptDialogCalls(code).length;
  assert.equal(found(`if (!window.confirm(this.t("Leave the account?"))) return;`), 1);
  assert.equal(found(`const next = window.prompt("Edit message", current);`), 1);
  assert.equal(found(`alert("Saved");`), 1);
  assert.equal(found(`globalThis.alert("x")`), 1);
  assert.equal(found(`  async confirm(message, options = {}) {`), 0);
  assert.equal(found(`  confirm(message) {`), 0);
  assert.equal(found(`function prompt() {`), 0);
  assert.equal(found(`await this.notifier.confirm("Sure?")`), 0);
  assert.equal(found(`await appDialogs.confirm("Sure?")`), 0);
  assert.equal(found(`// never window.confirm("x")`), 0);
  assert.equal(found(`description: "anything SPICE does not confirm (capture may need a click)",`), 0);
  assert.equal(found(`/* window.alert("x") */ const a = 1;`), 0);
});

test("first-party client code never calls window.alert/confirm/prompt", { timeout: 60_000 }, () => {
  const violations = [];
  for (const file of clientFiles(WEB_RUNTIME)) {
    for (const hit of findScriptDialogCalls(fs.readFileSync(file, "utf8"))) {
      violations.push(`  - ${path.relative(REPO_ROOT, file)}:${hit.line}: ${hit.code}`);
    }
  }
  assert.equal(violations.length, 0, `WebKitGTK shows these as its stock GTK dialog. Use this.confirmDialog()/destructiveDialog()/promptDialog() or appDialogs from "@appmage/app-sdk/component", awaited:\n${violations.join("\n")}`);
});

test("the shared client guard shows alert() through the OS dialog and logs sync confirm/prompt", async () => {
  const { installScriptDialogGuard } = await import("../src/client/core/ScriptDialogGuard.js");
  const native = [];
  const shown = [];
  const warnings = [];
  const win = {
    alert: (m) => native.push(["alert", m]),
    confirm: (m) => { native.push(["confirm", m]); return true; },
    prompt: (m, d) => { native.push(["prompt", m, d]); return "typed"; },
    AppMageDialog: { alert: async (m) => { shown.push(m); return true; } },
  };
  const logger = { warn: (m) => warnings.push(m), info() {} };
  assert.equal(installScriptDialogGuard(win, { logger }), true);
  assert.equal(installScriptDialogGuard(win, { logger }), false, "installed once");
  assert.equal(win.alert("Saved"), undefined);
  assert.deepEqual(shown, ["Saved"], "alert() goes to the OS dialog");
  assert.equal(win.confirm("Sure?"), true, "confirm() keeps its synchronous answer (the shell's OS dialog gives it)");
  assert.equal(win.prompt("Name?", "x"), "typed");
  assert.deepEqual(native, [["confirm", "Sure?"], ["prompt", "Name?", "x"]], "alert() never reaches WebKit");
  assert.equal(warnings.length, 3, "every script dialog from our code is logged with its caller");
});
