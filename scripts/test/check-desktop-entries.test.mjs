import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { builtPrograms, checkDesktopEntries, defaultProblems, entryProblems } from "../check-desktop-entries.mjs";

const built = builtPrograms('cp a "$BUILD_TREE/usr/bin/shell"\ncat > "$BUILD_TREE/usr/bin/os-cfg" <<E\n');
const modes = { "/usr/bin/there": 0o100755, "/usr/bin/plain": 0o100644, "/usr/local/bin/local": 0o100755 };
const problems = async (text) => (await entryProblems(text, { built, mode: async (program) => modes[program] ?? null })).map(([line, why]) => `${line} ${why}`);

test("a program that is in the image and may be run passes, by its place or its name", async () => {
  assert.deepEqual(await problems('[Desktop Entry]\nExec=/usr/bin/there %U\nTryExec=there\n[Desktop Action New]\nExec=local --new\nExec=/usr/bin/shell --app\nExec=env A=1 os-cfg rpc\nExec=A="b c" there'), []);
});

test("a missing program, one that isn't executable and a line that can't be read are reported, in every group", async () => {
  assert.deepEqual(await problems('Exec=/usr/bin/gone %U\n[Desktop Action New]\nExec=nowhere\nTryExec=/usr/bin/plain\nExec=there "open'), [
    "1 /usr/bin/gone isn't in the image", "3 nowhere isn't in the image", "4 /usr/bin/plain isn't executable", "5 this line can't be read"]);
});

test("a default app needs an entry that claims the type", async () => {
  const entry = async (name) => (name === "a.desktop" ? "[Desktop Entry]\nMimeType=text/plain;text/html;\n" : null);
  assert.deepEqual(await defaultProblems("[Default Applications]\ntext/plain=a.desktop\ntext/css=a.desktop\ntext/html=a.desktop;gone.desktop\n", entry), [
    [3, "a.desktop isn't there or doesn't claim text/css"], [4, "gone.desktop isn't there or doesn't claim text/html"]]);
});

test("the shipped entries pass", async () => {
  const { entries, findings } = await checkDesktopEntries(path.resolve(import.meta.dirname, "../.."));
  assert.ok(entries > 20);
  assert.deepEqual(findings, []);
});
