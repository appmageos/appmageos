// A test file that no step names is found and run; nothing is forgotten because nobody wrote it down.
import test from "node:test";
import assert from "node:assert/strict";
import { commandFor, looseTests } from "../run-loose-tests.mjs";

test("every test file that no other step names is found", () => {
  const files = ["tests/test_new.py", "tests/test_named.py", "scripts/test/new.test.mjs", "scripts/test/named.test.mjs", "scripts/just/deep/new.test.sh",
    "tests/root1/test_a.py", "scripts/test/helper.mjs", "subsystems/a/tests/a.test.js"];
  assert.deepEqual(looseTests(files, "python3 -m unittest tests.test_named\nnode --test scripts/test/named.test.mjs"), ["tests/test_new.py", "scripts/test/new.test.mjs", "scripts/just/deep/new.test.sh"]);
});

test("each kind of file has its own program", () => {
  assert.deepEqual(commandFor("tests/platform/test_a.py", ""), ["python3", "-m", "unittest", "tests.platform.test_a"]);
  assert.deepEqual(commandFor("scripts/test/a.test.mjs", 'import { test } from "node:test";'), ["node", "--test", "scripts/test/a.test.mjs"]);
  assert.deepEqual(commandFor("scripts/test/a.test.mjs", 'import { test } from "bun:test";'), ["bun", "test", "./scripts/test/a.test.mjs"]);
  assert.deepEqual(commandFor("scripts/test/a.test.mjs", `import test from "node:test";\n  await writeFile(file, "import { test } from 'bun:test';");`), ["node", "--test", "scripts/test/a.test.mjs"], "only its own imports count");
  assert.deepEqual(commandFor("scripts/test/a.test.sh", ""), ["bash", "scripts/test/a.test.sh"]);
});
