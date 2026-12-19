import test from "node:test";
import assert from "node:assert/strict";
import { isTestHarnessPath, findRawConsole, standaloneLogIsBound, activeLines } from "./helpers/logging-guard-scan.js";

// The whole-OS logging guard must exclude genuine test harness code and bound-parameter loggers WITHOUT weakening
// production detection. Every case below is a synthetic fixture; the repository scan itself lives in no-raw-console-in-prod.test.js.

test("test harness paths are classified by directory segment or test file name, never by substring", () => {
  for (const path of ["web-runtime/apps/system-ui-server/tests/support/perf-measure.mjs", "a/test/helper.js", "src/client/Thing.test.js", "x/y.spec.mjs", "tests/screenshot-agent-control.test.js"]) {
    assert.equal(isTestHarnessPath(path), true, path);
  }
  for (const path of ["web-runtime/apps/system-ui-server/src/server/services/MediaDecoder.js", "experience-host/assets/sdk/surface.js", "src/attests/probe.js", "src/server/latests.js", "src/client/protests/panel.js", "scripts/testing-tools.mjs"]) {
    assert.equal(isTestHarnessPath(path), false, path);
  }
});

test("raw console calls are still found in production code and ignored in comments and strings that are comments", () => {
  const production = "export function f(){\n  console.warn(`bad ${1}`);\n}\n";
  assert.deepEqual(findRawConsole(production), [{ line: 2, code: "console.warn(`bad ${1}`);" }]);
  assert.deepEqual(findRawConsole("// console.log('doc')\n/*\n console.error('x')\n*/\nconst a = 1;\n"), []);
  assert.equal(findRawConsole("this.log.info('ok'); window.console_x = 1;").length, 0);
  // the classification is the only exclusion: the same text under a production path is a violation
  assert.equal(isTestHarnessPath("src/server/helpers/console-user.js"), false);
});

test("a log bound by the enclosing function's parameters is recognised only inside that function", () => {
  const bound = `class Decoder {\n  constructor({ onState, onError, log, spawnWorker = spawn }) {\n    this.child.stderr.on("data", chunk => log.debug("x", {}));\n  }\n}\n`;
  assert.equal(standaloneLogIsBound(bound), true, "destructured constructor parameter");
  assert.equal(standaloneLogIsBound("function run(a, log) {\n  log.warn('x');\n}\n"), true, "plain parameter named log");
  assert.equal(standaloneLogIsBound("const run = (log) => {\n  log.info('x');\n};\n"), true, "arrow parameter named log");
  // not a blanket allowance: a use OUTSIDE the binding function, or no binding at all, stays a violation
  assert.equal(standaloneLogIsBound("function a({ log }) { return 1; }\nfunction b() {\n  log.error('x');\n}\n"), false, "use outside the binding function");
  assert.equal(standaloneLogIsBound("function b() {\n  log.error('x');\n}\n"), false, "no binding");
  assert.equal(standaloneLogIsBound("const o = { log: {} };\nfunction b() {\n  log.warn('x');\n}\n"), false, "a property named log is not a binding");
  assert.equal(standaloneLogIsBound("this.log.warn('x'); other.log.error('y');\n"), true, "member access is not a standalone use");
  // the long-standing file-level forms still work
  assert.equal(standaloneLogIsBound("import { log } from './l.js';\nlog.info('x');\n"), true);
  assert.equal(standaloneLogIsBound("const log = Logger.getLogger('x');\nlog.info('x');\n"), true);
});

test("activeLines drops line and block comments only", () => {
  const lines = activeLines("a();\n// b();\n/* c();\n d(); */\ne();\n").map(item => item.trimmed).filter(Boolean);
  assert.deepEqual(lines, ["a();", "e();"]);
});

test("binding classification is real scope analysis: renamed destructuring, defaults and other scopes do not bind log", () => {
  // Reproduction 1: the destructured property is RENAMED, so `log` itself is not bound
  assert.equal(standaloneLogIsBound("function f({ log: other }) {\n  log.error('x');\n}\n"), false, "log renamed to other");
  assert.equal(standaloneLogIsBound("function f({ log: other }) {\n  other.error('x');\n}\n"), true, "the renamed binding is a different identifier; log is not used");
  // Reproduction 2: a default-valued log parameter binds only inside its own function; a use outside is unbound
  assert.equal(standaloneLogIsBound("function f({ log = console } = {}) {\n  log.info('inside');\n}\nfunction g() {\n  log.error('outside');\n}\n"), false, "default parameter, use outside");
  assert.equal(standaloneLogIsBound("function f({ log = fallback } = {}) {\n  log.info('inside');\n}\n"), true, "default parameter, use inside its own function");
  assert.equal(standaloneLogIsBound("function f(log = fallback) {\n  log.info('inside');\n}\nlog.warn('top level');\n"), false, "plain default parameter, top level use");
  // retained positive scope: the MediaDecoder shape, including use in a nested arrow inside the constructor
  assert.equal(standaloneLogIsBound("class MediaDecoder {\n  constructor({ onState, onError, log, spawnWorker = spawn }) {\n    this.child.stderr.on('data', chunk => log.debug('d', { m: chunk }));\n  }\n  other() {\n    return 1;\n  }\n}\n"), true);
  assert.equal(standaloneLogIsBound("class MediaDecoder {\n  constructor({ log }) {\n    this.a = 1;\n  }\n  later() {\n    log.warn('no binding in this method');\n  }\n}\n"), false, "a sibling method does not see the constructor parameter");
  // other scoping rules
  assert.equal(standaloneLogIsBound("function f() {\n  const log = make();\n  log.info('x');\n}\nfunction g() {\n  log.info('y');\n}\n"), false, "a local declaration binds only its function");
  assert.equal(standaloneLogIsBound("function f() {\n  { const log = make(); }\n  log.info('x');\n}\n"), false, "a block-scoped const does not escape its block");
  assert.equal(standaloneLogIsBound("function f() {\n  if (a) { var log = make(); }\n  log.info('x');\n}\n"), true, "var hoists to the function");
  assert.equal(standaloneLogIsBound("try { x(); } catch (log) {\n  log.error('x');\n}\n"), true, "catch parameter");
  assert.equal(standaloneLogIsBound("log = getLog();\nlog.info('x');\n"), false, "an assignment is not a declaration");
  assert.equal(standaloneLogIsBound("const log = {};\nconst { x: log2 } = {};\nlog2.info('x');\n"), true, "log2 is not a log use; nothing to bind");
  assert.equal(standaloneLogIsBound("this is not javascript ((\nlog.info('x');"), false, "an unparseable source is never treated as bound");
});
