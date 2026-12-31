// Writes what check.py needs: the shipped wayfire.ini, the same with changed shortcuts as the session server
// writes it, one with every recordable key bound, and a page that records keys as Settings does.
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { KEY_OF_CODE } from "../../../src/client/core/ShortcutKeys.js";
import { applyShortcuts, readIni, readMetadata } from "../../../src/server/desktop/GlobalShortcuts.js";

const out = process.argv[2];
const app = path.resolve(import.meta.dirname, "../../..");
const shippedText = await readFile(path.join(app, "../../../../mkosi.extra/etc/skel/.config/wayfire.ini"), "utf8");
const defaults = {};
for (const file of await readdir(path.join(out, "metadata"))) Object.assign(defaults, readMetadata(await readFile(path.join(out, "metadata", file), "utf8")));

const chosen = { files: "<super> KEY_J", lock: "<super> KEY_SLASH", shortcuts: "<ctrl> <alt> KEY_LEFTBRACE", snap_left: "<super> KEY_H", close_window: "<super> KEY_X" };
const change = (text) => {
  const result = applyShortcuts(text, { chosen, shipped: readIni(shippedText), defaults });
  if (result.refused.length) throw new Error(`refused: ${JSON.stringify(result.refused)}`);
  return result.text;
};
// Our own plugins are not in this container; a shortcut writes its action to a file instead of asking the session server.
const testable = (text) => text.replace(/^plugins\s*=(?:.*\\\n)*.*$/mu, (list) => `plugins = ${readIni(`[core]\n${list}`).core.plugins.split(/\s+/u).filter((name) => name && !/^appmage-|^autostart$/u.test(name)).join(" ")} stipc ipc-rules`)
  .replace(/^(command_\w+) = .*action=(\w+)$/gmu, "$1 = echo $2 >> /out/actions");
const layout = (text, name) => text.replace(/^\[input\]$/mu, `[input]\nxkb_layout = ${name}`);

await writeFile(path.join(out, "shipped.ini"), testable(shippedText));
await writeFile(path.join(out, "changed.ini"), testable(change(shippedText)));
await writeFile(path.join(out, "russian.ini"), testable(change(layout(shippedText, "ru"))));
await writeFile(path.join(out, "japanese.ini"), testable(layout(shippedText, "jp")));
await writeFile(path.join(out, "mirrored.ini"), `${testable(shippedText)}\n[output:HEADLESS-2]\nmode = mirror HEADLESS-1\n`);
const names = [...new Set(Object.values(KEY_OF_CODE))];
await writeFile(path.join(out, "keys.ini"), testable(shippedText).replace(/^\[command\]$[\s\S]*?(?=^\[)/mu,
  `[command]\n${names.map((name) => `binding_t${name.toLowerCase()} = <ctrl> <alt> <shift> <super> KEY_${name}\ncommand_t${name.toLowerCase()} = echo ${name} >> /out/actions`).join("\n")}\n\n`)
  .replace(/^\[(?:switcher|vswitch|wm-actions)\]$[\s\S]*?(?=^\[|(?![\s\S]))/gmu, ""));
await writeFile(path.join(out, "keys.json"), JSON.stringify(names));

const source = async (file) => (await readFile(path.join(app, "src/client/core", file), "utf8")).replace(/^import .*$/gmu, "").replace(/^export /gmu, "");
await writeFile(path.join(out, "page.html"), `<!doctype html><title>x</title><body tabindex="0" autofocus>page<script>
${await source("TextFieldKeys.js")}
${await source("ShortcutKeys.js")}
const recorder = new ShortcutRecorder();
window.addEventListener("keyup", (event) => recorder.keyup(event), true);
window.addEventListener("keydown", (event) => { event.preventDefault(); webkit.messageHandlers.keys.postMessage(JSON.stringify({ code: event.code, key: event.key, superKey: isSuperKey(event), metaKey: event.metaKey, ...recorder.keydown(event) })); }, true);
document.body.focus(); webkit.messageHandlers.keys.postMessage('{"ready":true}');
</script>`);
