// The desktop entries of the built-in apps start something: xdg-open, a Box or a Flatpak app uses them, not our launcher.
// What os-app-launch does with a file or an address: tests/test_os_app_launch.py.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const extra = path.join(root, "mkosi.extra");
const applications = path.join(extra, "usr/share/applications");
const buildScript = readFileSync(path.join(root, "scripts/build-os.sh"), "utf8");
const everyEntry = ["usr/share/applications", "etc/xdg/autostart"].map(folder => path.join(extra, folder)).filter(existsSync)
  .flatMap(folder => readdirSync(folder).filter(name => name.endsWith(".desktop")).map(name => [name, readFileSync(path.join(folder, name), "utf8")]));
const entries = readdirSync(applications).filter(name => name.startsWith("org.appmage.")).map(name => [name, readFileSync(path.join(applications, name), "utf8")]);

/** In mkosi.extra and executable, or written into the image by scripts/build-os.sh. */
function shipped(program) {
  const file = path.join(extra, program);
  if (existsSync(file)) return Boolean(statSync(file).mode & 0o111);
  return ["cp", "cat >", "install"].some(verb => buildScript.split("\n").some(line => line.startsWith(verb) && line.includes(`"$BUILD_TREE${program}"`)));
}

test("every desktop entry we ship, and each of its actions, names a program the image contains", () => {
  assert.ok(everyEntry.length > 20);
  const missing = everyEntry.flatMap(([name, text]) => {
    const programs = [...text.matchAll(/^(?:Try)?Exec=\s*"?([^\s"]+)/gmu)].map(match => match[1]);
    if (!programs.length && !/^(Hidden|DBusActivatable)=true/mu.test(text)) return [`${name}: no program`];
    return programs.filter(program => !program.startsWith("/") || !shipped(program)).map(program => `${name}: ${program}`);
  });
  assert.deepEqual(missing, []);
  assert.equal(shipped("/usr/bin/appmage-desktop-launch"), false, "a program no image contains is found");
});

test("an app that opens files or addresses is given them", () => {
  const without = entries.filter(([, text]) => /^MimeType=\S/mu.test(text) && !/^Exec=.*%[uUfF]\s*$/mu.test(text)).map(([name]) => name);
  assert.deepEqual(without, []);
});
