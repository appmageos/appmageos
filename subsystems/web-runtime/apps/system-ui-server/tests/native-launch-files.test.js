// A native app gets the file it is opened with as one argument, exactly as the file is called: no shell reads the
// Exec line of its desktop entry. The entries are read by the real registry; a small program stands in for each app
// and writes down the arguments it got. The names are harmless on purpose.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import { AppsSearchProvider } from "../src/server/search/providers/AppsSearchProvider.js";

const NAMES = ["plain.txt", "two words.txt", "it's.txt", 'a "b".txt', "$HOME.txt", "$'x.txt", "$&.txt", "$`.txt", "$$.txt", "`echo no`.txt", "$(echo no).txt", "a;b&c|d.txt",
  "line\nbreak.txt", "back\\slash.txt", "50%f %U.txt", "@@.txt", "-n", "--help", "~", "*", "குறிப்புகள் 1.txt", "ملاحظات.txt"];
const FORMS = { bare: "%f", "an address": "%U", "in double quotes": '"%f"', "inside a word": "--file=%f", "inside a quoted word": '"--file=%f"', "between others": "-a %F -b", "without a code": "" };

let root, recorder;
beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "native-launch-")));
  recorder = path.join(root, "app");
  fs.writeFileSync(recorder, `#!/bin/bash\nprintf '%s\\0' "$@" > ${root}/got\n`, { mode: 0o755 });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** Starts what the service asks for (a list of arguments; before 0.3.1 a line for bash) and returns the app's arguments. */
function start(command) {
  fs.rmSync(path.join(root, "got"), { force: true });
  const [file, ...args] = Array.isArray(command) ? command : ["bash", "-c", command];
  spawnSync(file, args, { cwd: root, timeout: 20_000 });
  const got = path.join(root, "got");
  return fs.existsSync(got) ? fs.readFileSync(got, "utf8").split("\0").slice(0, -1) : null;
}

async function registryWith(entries) {
  const commands = [];
  const processes = { launchUserCommand: async (command) => { commands.push(command); return { success: true }; }, runUserCommand: async () => ({ success: true, stdout: "" }) };
  const user = { name: "me", username: "me", uid: "1000", home: root };
  const services = { OSIdentityService: { requireCurrentUser: () => user, getCurrentUser: () => user, readPasswdUsers: () => [user] }, OSProcessService: processes,
    OSConfigurationService: { getSettings: async () => ({}), saveSettings: async () => ({}) }, FileManagerService: { findArchiveSegment: async () => null } };
  const server = { getService: async (name) => services[name] || null, getEventManager: () => ({ emit() {}, on() {} }), io: { emit() {} }, contextManager: { get: () => null } };
  const registry = new DesktopAppRegistryService(server, { watch: false, manifestPath: "/nonexistent.json" });
  registry.refresh = async () => registry.apps; // this computer's own apps are not read
  await registry.initialize();
  registry.processService = processes;
  const apps = [];
  Object.defineProperty(registry, "apps", { get: () => apps, set() {} });
  for (const [id, exec, more = ""] of entries) {
    const file = path.join(root, `${id}.desktop`);
    fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=${id}\nExec=${exec}\n${more}`);
    apps.push(await registry.parseDesktopFile(file));
  }
  registry.getApps = async () => apps;
  return { registry, commands, server };
}

for (const [form, code] of Object.entries(FORMS)) {
  test(`the file is one argument: ${form}`, async () => {
    const { registry, commands } = await registryWith([["org.example.App", `${recorder} ${code}`]]);
    for (const name of NAMES) {
      const file = `/tmp/${name}`;
      await registry.launchApp("org.example.App", { filePath: file });
      const expected = { "inside a word": [`--file=${file}`], "inside a quoted word": [`--file=${file}`], "between others": ["-a", file, "-b"] }[form] || [file];
      expect(start(commands.at(-1))).toEqual(expected);
    }
  });
}

test("the codes for an icon, a name and the entry are not the file", async () => {
  const { registry, commands } = await registryWith([["org.example.App", `${recorder} %i --name=%c %k %f`]]);
  await registry.launchApp("org.example.App", { filePath: "/tmp/a b" });
  expect(start(commands.at(-1))).toEqual(["--name=", "/tmp/a b"]);
});

test("Flatpak's markers stay around a file and go without one", async () => {
  const { registry, commands } = await registryWith([["org.example.App", `${recorder} run --file-forwarding org.example.App @@u %U @@`]]);
  await registry.launchApp("org.example.App", { filePath: "/tmp/$'a b" });
  expect(start(commands.at(-1))).toEqual(["run", "--file-forwarding", "org.example.App", "@@u", "/tmp/$'a b", "@@"]);
  await registry.launchApp("org.example.App", {});
  expect(start(commands.at(-1))).toEqual(["run", "--file-forwarding", "org.example.App"]);
});

test("a file opens in the app of its type, whatever it is called", async () => {
  const { registry, commands } = await registryWith([
    ["org.example.Writer", `${recorder} writer %f`, "MimeType=text/x-example;\n"], ["org.example.Viewer", `${recorder} viewer %f`, "MimeType=image/x-example;\n"]]);
  registry.fileHandlers = async (type) => ({ defaultAppId: registry.apps.find((app) => app.mimeTypes.includes(type))?.id });
  registry.resolveMimeType = async (file) => (file.endsWith(".pic") ? "image/x-example" : "text/x-example");
  for (const name of ["ordinary.note", "ordinary.pic", "two words.note", "குறிப்பு.pic", "$'x.note", "ملاحظات `x`.pic"]) {
    const file = path.join(root, name);
    fs.writeFileSync(file, "x");
    await registry.openFile(file);
    expect(start(commands.at(-1))).toEqual([name.endsWith(".pic") ? "viewer" : "writer", file]);
  }
});

test("an app's own action starts its program with its arguments", async () => {
  const { registry, commands, server } = await registryWith([["org.example.App", `${recorder} %U`, `Actions=new;\n\n[Desktop Action new]\nName=New\nExec=${recorder} --new "two words" %U\n`]]);
  const provider = Object.assign(Object.create(AppsSearchProvider.prototype), { appServer: server, getAppRegistry: async () => registry });
  await provider.execute({ rawId: "org.example.App" }, "action:new");
  expect(start(commands.at(-1))).toEqual(["--new", "two words"]);
});
