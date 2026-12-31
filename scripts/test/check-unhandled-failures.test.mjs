import test from "node:test";
import assert from "node:assert/strict";
import { pageErrorListeners } from "../check-unhandled-failures.mjs";

test("a client's own listener for the page's errors is found; one on an element is not", () => {
  const found = [
    'window.addEventListener("unhandledrejection", this._crashRejectionHandler);',
    'window.addEventListener("error", this._crashErrorHandler);',
    "globalThis.onerror = () => {};",
    "addEventListener('error', fail);",
    "self.onunhandledrejection = fail;",
  ];
  const allowed = ['image.addEventListener("error", retry);', "script.onerror = reject;", 'socket.on("error", log);', '// window.addEventListener("error", x)', "if (window.onerror === null) {}"];
  assert.deepEqual(pageErrorListeners([...found, ...allowed].join("\n")), [1, 2, 3, 4, 5]);
});

test("other spellings are found too", () => {
  for (const source of [
    'window.addEventListener(\n  "error",\n  fail);',
    'window\n  .addEventListener("error", fail);',
    'const page = window;\npage.addEventListener("error", fail);',
    'this._page = globalThis;\nthis._page.onerror = fail;',
    'function watch({ target = window }) { target.addEventListener("error", fail); }',
    'window["onerror"] = fail;',
    'window["addEventListener"]("error", fail);',
    "window.onerror ||= fail;",
    "/* once */ window.onerror = fail;",
    'const url = "https://x"; window.onerror = fail;',
  ]) assert.equal(pageErrorListeners(source).length, 1, source);
  for (const source of ['/*\n window.onerror = fail;\n*/', "const width = window.innerWidth;\nwidth.onerror = fail;", 'image.addEventListener(\n "error", retry);']) assert.deepEqual(pageErrorListeners(source), [], source);
});
