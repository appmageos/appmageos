// Start-at-login entries: one plain Exec line, and entries written the old way made plain at sign-in.
import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appExecLine, execArgument, plainStartupEntry, repairStartupEntries, startupEntry } from "../src/server/desktop/StartupEntries.js";

const ID = "org.appmage.TextEditor";
const ADDRESS = "http://localhost:7070/text-editor?a=1&b=%20";
const oldEntry = (id = ID, more = "X-GNOME-Autostart-enabled=true\n") =>
  `[Desktop Entry]\nType=Application\nName=Text Editor\nExec=SHELL="/bin/bash" MADE_UP_SECRET="canary \\" 'x' $y" EMPTY="" /usr/bin/shell --app-mode --client-decorated --app-id '${id}' --app-url '${ADDRESS}'\nIcon=bi-pencil\n${more}`;
const PLAIN = `Exec=/usr/bin/shell --app-mode --client-decorated --app-id ${ID} --app-url "http://localhost:7070/text-editor?a=1&b=%%20"`;

test("an app's Exec line starts with the program and quotes what the format reserves", () => {
  assert.equal(`Exec=${appExecLine(ID, ADDRESS)}`, PLAIN);
  assert.equal(execArgument("a b"), '"a b"');
  assert.equal(execArgument('$x"'), '"\\\\$x\\\\""');
  assert.throws(() => execArgument("a\nHidden=true"), { code: "INVALID_COMMAND_INPUT" });
});

test("a name or comment cannot add a key, and a command cannot either", () => {
  const entry = startupEntry({ name: "A\nExec=other", exec: "prog", comment: "c\r\nHidden=true" });
  assert.deepEqual(entry.split("\n").filter((l) => /^(Exec|Hidden)=/u.test(l)), ["Exec=prog"]);
  assert.throws(() => startupEntry({ name: "A", exec: "prog\nHidden=true" }), { code: "INVALID_COMMAND_INPUT" });
});

test("only our own line for the same app is made plain", () => {
  assert.equal(plainStartupEntry(oldEntry(), ID).split("\n")[3], PLAIN);
  assert.equal(plainStartupEntry(oldEntry("org.other.App"), ID), null);
  assert.equal(plainStartupEntry(`Exec=A="1" /usr/bin/other --app-id '${ID}'`, ID), null);
  assert.equal(plainStartupEntry(startupEntry({ name: "T", exec: appExecLine(ID, ADDRESS) }), ID), null);
});

test("sign-in rewrites the old entries, keeps the person's choice and touches nothing else", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "startup-entries-"));
  try {
    const own = path.join(dir, `${ID}.desktop`), off = path.join(dir, "org.appmage.Files.desktop"), foreign = path.join(dir, "foreign.desktop");
    await writeFile(own, oldEntry());
    await chmod(own, 0o600);
    await writeFile(off, oldEntry("org.appmage.Files", "X-GNOME-Autostart-enabled=false\nHidden=true\n"));
    const foreignText = 'Exec=TOKEN="mine" /opt/other/run\n';
    await writeFile(foreign, foreignText);
    const before = await stat(foreign);
    await symlink(foreign, path.join(dir, "link.desktop"));

    const result = await repairStartupEntries(dir);
    assert.deepEqual(result.rewritten.sort(), ["org.appmage.Files.desktop", `${ID}.desktop`]);
    assert.deepEqual(result.failed, []);
    assert.equal(await readFile(own, "utf8"), oldEntry().replace(/^Exec=.*$/mu, () => PLAIN));
    assert.equal((await stat(own)).mode & 0o777, 0o600);
    assert.match(await readFile(off, "utf8"), /X-GNOME-Autostart-enabled=false\nHidden=true\n$/u);
    assert.doesNotMatch(await readFile(off, "utf8"), /canary/u);
    assert.equal(await readFile(foreign, "utf8"), foreignText);
    assert.equal((await stat(foreign)).mtimeMs, before.mtimeMs);
    assert.equal((await lstat(path.join(dir, "link.desktop"))).isSymbolicLink(), true);
    assert.deepEqual(await repairStartupEntries(dir), { rewritten: [], failed: [] });
    assert.deepEqual(await repairStartupEntries(path.join(dir, "absent")), { rewritten: [], failed: [] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
