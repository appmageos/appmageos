// A test file that nobody runs is found, wherever it is.
import test from "node:test";
import assert from "node:assert/strict";
import { problems, reaches } from "../check-tests-are-run.mjs";

const APPS = "subsystems/web-runtime/apps";
const STEPS = `python3 -m unittest discover -s tests/root1
# python3 -m unittest discover -s tests/storage
python3 subsystems/a/test_named.py
npm --prefix ${APPS}/server test`;
const PACKAGES = { app: "bun test --isolate tests ../server/tests/x.test.js", server: "bun test tests/unit/gateway-*.test.js", lonely: "bun test tests" };
const read = (file) => { const name = file.split("/").at(-2); return PACKAGES[name] ? JSON.stringify({ scripts: { test: PACKAGES[name] } }) : null; };
const check = (...files) => problems([`${APPS}/app/app.json`, ...files], read, STEPS, {});

test("what a step or a package's own command runs is fine", () => {
  assert.deepEqual(check("tests/test_new.py", "scripts/test/new.test.mjs", "tests/root1/test_a.py", "subsystems/a/test_named.py",
    `${APPS}/app/tests/deep/a.test.js`, `${APPS}/server/tests/unit/gateway-a.test.js`, "subsystems/a/helper.py"), []);
});

test("each way to be forgotten is named", () => {
  const forgotten = ["tests/storage/test_a.py", "scripts/test/new.spec.ts", "subsystems/a/test_new.py", "subsystems/a/named.test.mjs",
    `${APPS}/app/src/a.test.js`, `${APPS}/server/tests/unit/other.test.js`, `${APPS}/server/tests/gateway-a.test.js`];
  assert.deepEqual(check(...forgotten).map((line) => line.split(": ")[0]).sort(), [...forgotten].sort());
  assert.deepEqual(check(`${APPS}/lonely/tests/a.test.js`, `${APPS}/lonely/tests/b.test.js`), [`${APPS}/lonely: test-all.sh doesn't run its tests (2 files)`]);
});

test("a reason keeps a file apart, and a reason without a file is out of date", () => {
  const apart = { "subsystems/a/test_new.py": "needs a screen" };
  assert.deepEqual(problems(["subsystems/a/test_new.py", "scripts/public-export/a.txt"], read, STEPS, apart), []);
  assert.equal(problems(["scripts/public-export/a.txt"], read, STEPS, apart).length, 1);
});

test("a package's command reaches folders, files and patterns", () => {
  assert.equal(reaches("node ../../../../scripts/run-bun-suite.mjs .", "tests/deep/a.test.js"), true);
  assert.equal(reaches("node --test tests/*.test.js", "tests/a.test.js"), true);
  assert.equal(reaches("node --test tests/*.test.js", "tests/deep/a.test.js"), false);
  assert.equal(reaches("bun test tests", "tests-old/a.test.js"), false);
});
