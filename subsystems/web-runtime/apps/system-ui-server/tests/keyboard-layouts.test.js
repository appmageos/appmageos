// TASK-897: every keyboard layout of the system's XKB registry, with its variants, named in the
// person's language; the chosen layout and variant reach the session's wayfire.ini at once.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseRulesList, parseMo, XkbRegistry, XKB_RULES_LIST, FALLBACK_LAYOUTS } from "../src/server/helpers/xkb-registry.js";
import KeyboardLayout, { withXkbInput } from "../src/server/helpers/os-config/KeyboardLayout.js";

const HELPER = new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage_keyboard.py", import.meta.url).pathname;
const RULES = `! model
  pc105           Generic 105-key PC

! layout
  custom          A user-defined custom Layout
  us              English (US)
  de              German
  gb              English (UK)

! variant
  intl            us: English (US, intl., with dead keys)
  nodeadkeys      de: German (no dead keys)
  extd            gb: English (UK, extended, Windows)

! option
  grp             Switching to another layout
`;

/** A little-endian gettext .mo file holding PAIRS. */
function mo(pairs) {
  const entries = Object.entries(pairs).sort(([a], [b]) => (a < b ? -1 : 1));
  const header = 28, tables = entries.length * 8;
  let offset = header + tables * 2;
  const ids = [], values = [];
  for (const [id] of entries) { ids.push([Buffer.byteLength(id), offset]); offset += Buffer.byteLength(id) + 1; }
  for (const [, value] of entries) { values.push([Buffer.byteLength(value), offset]); offset += Buffer.byteLength(value) + 1; }
  const buffer = Buffer.alloc(offset);
  buffer.writeUInt32LE(0x950412de, 0); buffer.writeUInt32LE(0, 4); buffer.writeUInt32LE(entries.length, 8);
  buffer.writeUInt32LE(header, 12); buffer.writeUInt32LE(header + tables, 16);
  [...ids, ...values].forEach(([length, at], i) => { buffer.writeUInt32LE(length, header + i * 8); buffer.writeUInt32LE(at, header + i * 8 + 4); });
  entries.forEach(([id, value], i) => { buffer.write(id, ids[i][1]); buffer.write(value, values[i][1]); });
  return buffer;
}

const files = (map) => async (file) => {
  if (!(file in map)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
  return map[file];
};

test("the registry's layouts come with their variants, in the file's own names", () => {
  const list = parseRulesList(RULES);
  assert.deepEqual(list.map(l => l.code), ["us", "de", "gb"]);
  assert.deepEqual(list.find(l => l.code === "de").variants, [{ code: "nodeadkeys", name: "German (no dead keys)" }]);
  assert.equal(list.some(l => l.code === "pc105" || l.code === "grp"), false, "models and options are not layouts");
});

test("names are in the person's language where xkeyboard-config translates them, sorted by that name", async () => {
  const registry = new XkbRegistry({ rulesList: "/rules", localeDir: "/locale", read: files({
    "/rules": RULES,
    "/locale/es/LC_MESSAGES/xkeyboard-config.mo": mo({ "German": "Alemán", "English (US)": "Inglés (EE. UU.)", "German (no dead keys)": "Alemán (sin teclas muertas)" }),
  }) });
  const es = await registry.list("es");
  assert.deepEqual(es.map(l => l.name), ["Alemán", "English (UK)", "Inglés (EE. UU.)"], "untranslated names stay English");
  assert.equal(es[0].variants[0].name, "Alemán (sin teclas muertas)");
  assert.deepEqual((await registry.list("en")).map(l => l.name), ["English (UK)", "English (US)", "German"]);
  assert.equal((await registry.list("ta")).length, 3, "no catalogue for a language: English names");
  assert.equal(await registry.has("de", "nodeadkeys"), true);
  assert.equal(await registry.has("de", "intl"), false);
});

test("an unreadable registry offers the short list, never an empty picker", async () => {
  const registry = new XkbRegistry({ rulesList: "/none", read: files({}) });
  assert.equal((await registry.list("en")).length, FALLBACK_LAYOUTS.length);
  assert.deepEqual(parseMo(Buffer.from("not a catalogue at all, but long enough")), new Map());
});

test("this machine's own registry has far more than the old eight layouts", async (t) => {
  try { await access(XKB_RULES_LIST); } catch { t.skip("no xkeyboard-config here"); return; }
  const list = await new XkbRegistry().list("en");
  assert.ok(list.length > 50, `${list.length} layouts`);
  assert.ok(list.find(l => l.code === "in")?.variants.some(v => v.code === "tam"), "Tamil is a variant of the Indian layout");
});

test("wayfire.ini gets the layout and variant in [input], and loses a variant no longer chosen", () => {
  const ini = "[core]\nplugins = a\n\n[input]\ncursor_size = 24\nxkb_layout = us\n\n[output]\nscale = 1\n";
  const de = withXkbInput(ini, "de", "nodeadkeys");
  assert.match(de, /\[input\]\nxkb_layout = de\nxkb_variant = nodeadkeys\ncursor_size = 24\n\n\[output\]/);
  assert.equal((de.match(/xkb_layout/g) || []).length, 1);
  const gb = withXkbInput(de, "gb");
  assert.doesNotMatch(gb, /xkb_variant/);
  assert.match(gb, /xkb_layout = gb/);
  assert.match(withXkbInput("[core]\nplugins = a\n", "fr"), /\[core\]\nplugins = a\n\n\[input\]\nxkb_layout = fr\n$/);
});

test("picking a layout and variant writes them to the person's wayfire.ini at once", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "kbd-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, "wayfire.ini"), "[input]\ncursor_size = 24\n");
  const service = { getCurrentUserPath: () => path.join(home, "wayfire.ini"), log: { info() {} }, identity: { requireCurrentUser: () => ({ home }) } };
  const helper = new KeyboardLayout(service, { registry: { list: async () => [] }, helper: HELPER });
  await helper.onSettingsChanged({ layout: "in", variant: "tam" }, { user: { home } });
  assert.match(await readFile(path.join(home, "wayfire.ini"), "utf8"), /xkb_layout = in,us\nxkb_variant = tam,\nxkb_options = grp:win_space_toggle/);
  await helper.onSettingsChanged({ layout: "us; rm -rf /", variant: "$(id)" }, { user: { home } });
  assert.match(await readFile(path.join(home, "wayfire.ini"), "utf8"), /xkb_layout = in,us\n/, "not a layout code: nothing changes");
});
