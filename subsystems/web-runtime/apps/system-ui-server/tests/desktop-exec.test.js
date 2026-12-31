// Reading the Exec line of a desktop entry (helpers/desktop-exec.js). Until 0.3.1 bash read it; for every entry the
// system brings and the usual foreign ones, the program still gets the same arguments.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { appCommand, execCommand, execWords } from "../src/server/helpers/desktop-exec.js";

const applications = path.resolve(import.meta.dirname, "../../../../../mkosi.extra/usr/share/applications");
const shipped = [];
for (const name of (await readdir(applications)).filter((file) => file.endsWith(".desktop"))) {
  for (const [, exec] of (await readFile(path.join(applications, name), "utf8")).matchAll(/^Exec=(.+)$/gmu)) shipped.push([name, exec.trim()]);
}
const FOREIGN = [
  ["one file", "gimp-3.0 %f"], ["files", "/usr/bin/audacity %F"], ["an address", "firefox %u"], ["addresses", "/usr/lib/firefox/firefox %U"], ["no code", "/usr/bin/htop"],
  ["Terminal=true", "vim %F"], ["quoted arguments", `sh -c "exec foot --title 'My notes' && true" dummy`], ["a quoted program", `"/opt/My App/app" --flag "a b" %U`],
  ["an environment prefix", "GDK_BACKEND=x11 /usr/bin/inkscape %F"], ["env", "env LC_ALL=C TERM=xterm /usr/bin/xterm -e top"], ["env with a quoted value", `env GTK_THEME="Adwaita dark" gedit %U`],
  ["DBusActivatable", "gapplication launch org.example.App %U"], ["Path= and options", "/opt/tool/bin/tool --class=tool --no-sandbox -- %U"],
  ["Flatpak", "/usr/bin/flatpak run --branch=stable --arch=x86_64 --command=app org.example.App"],
  ["Flatpak with files", "/usr/bin/flatpak run --branch=stable --command=app --file-forwarding org.example.App @@ %F @@"],
  ["Flatpak with addresses", "/usr/bin/flatpak run --branch=stable --command=app --file-forwarding org.example.App @@u %U @@"],
  ["Snap", "env BAMF_DESKTOP_FILE_HINT=/x/app.desktop /snap/bin/app %U"], ["AppImage", "/home/me/Applications/App-1.2.AppImage --no-sandbox %U"],
  ["Waydroid", "waydroid app launch org.example.app"], ["Wine", `env WINEPREFIX="/home/me/.wine" wine start /unix "/home/me/.wine/drive_c/App/App.exe" %f`],
  ["a Box", "/usr/bin/os-app-launch box:0f0f:org.example.App %U"], ["Java", "java -jar /opt/app/app.jar %F"], ["Electron", "electron39 /usr/lib/app/app.asar --ozone-platform-hint=auto %U"],
];

/** What the registry made of the line before 0.3.1, and the words bash made of that. */
function before(line, file) {
  const quoted = file && `'${file}'`;
  const command = file ? (/%[fFuUick]/u.test(line) ? line.replace(/%[fFuUick]/gu, () => quoted) : `${line} ${quoted}`)
    : line.replace(/\s*@@u?\s+%[fFuU]\s+@@/gu, "").replace(/%[fFuUick]/gu, "").trim();
  return execFileSync("bash", ["-c", `printf '%s\\0' ${command}`], { encoding: "utf8" }).split("\0").slice(0, -1);
}
/** `env` in front of NAME=value is how the assignment is done without a shell. */
const now = (line, file) => { const argv = execCommand(line, file); return /^[A-Za-z_]\w*=/u.test(line) ? argv.slice(1) : argv; };

test("every shipped entry and the usual foreign ones give the same arguments as before", () => {
  assert.ok(shipped.length > 20, String(shipped.length));
  for (const [name, line] of [...shipped, ...FOREIGN]) {
    for (const file of [null, "/home/me/notes.txt", "/home/me/My notes 2.txt", "https://example.com/a?b=c&d=e#f"]) assert.deepEqual(now(line, file), before(line, file), `${name}: ${line} with ${file}`);
  }
});

test("an assignment before the program goes through env", () => {
  assert.deepEqual(execCommand("A=1 B=2 app %f", "/x"), ["env", "A=1", "B=2", "app", "/x"]);
});

test("the escapes of an entry are read by its rules, where bash left some of them in", () => {
  assert.deepEqual(execWords(String.raw`env WINEPREFIX="/w" wine C:\\\\Apps\\\\Some\\ App.lnk`), ["env", "WINEPREFIX=/w", "wine", String.raw`C:\Apps\Some App.lnk`]);
  assert.deepEqual(execWords(String.raw`app "a\\$b \\"c\\" \\\\ d" "" e\sf`), ["app", 'a$b "c" \\ d', "", "e", "f"]);
  assert.deepEqual(execCommand("app 100%% %f", "/x"), ["app", "100%", "/x"]);
});

test("nothing in a line is run or replaced: no variables, no other programs, no files", () => {
  assert.deepEqual(execCommand("app $HOME ~ `x` $(x) ; other > file &"), ["app", "$HOME", "~", "`x`", "$(x)", ";", "other", ">", "file", "&"]);
});

test("a line that can't be read is refused", () => {
  for (const line of ['app "open', "app 'open", "", "   ", "%f", null, undefined]) assert.throws(() => execCommand(line), { code: "INVALID_EXEC" }, String(line));
});

test("codes the specification has withdrawn are left out, with and without a file", () => {
  assert.deepEqual(execCommand("app -d %d -n %n %D %N %v %m %f", "/x"), ["app", "-d", "-n", "/x"]);
  assert.deepEqual(execCommand("app %m"), ["app"]);
  assert.deepEqual(execCommand("app 50%%d"), ["app", "50%d"]);
});

test("an app whose line can't be read is named in the person's language", async () => {
  const appServer = { getService: async () => ({ getSettings: async () => ({ language: "es" }) }) };
  await assert.rejects(appCommand(appServer, { id: "x", name: "Notas" }, 'app "open'), { code: "INVALID_EXEC", message: "No se puede iniciar Notas: el comando con el que se instaló no es válido." });
  assert.deepEqual(await appCommand(appServer, { id: "x" }, "app %f", "/x"), ["app", "/x"]);
});
