// Spec: Calendar docs/usage.md ("Type a time"). The real field; the input is a stand-in with real events.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readTime, showTime, timeField } from "../src/client/components/OsTimeField.js";

const APPS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

class Input extends EventTarget {
  constructor(value) { super(); Object.assign(this, { value, style: {}, attributes: {}, focused: 0 }); }
  setAttribute(name, value) { this.attributes[name] = value; }
  focus() { this.focused += 1; }
  select() {}
  type(text) { this.value = text; this.dispatchEvent(new Event("change")); return this.value; }
  press(key) { const event = new Event("keydown", { cancelable: true }); Object.assign(event, { key }); this.dispatchEvent(event); return this.value; }
}
const english = { language: "en-US", hour12: true };

test("a time is understood as people type it", () => {
  const times = { 1130: "11:30", "1130p": "23:30", "11:30 pm": "23:30", "11:30 P.M.": "23:30", 2330: "23:30", 930: "09:30", 9: "09:00", "09": "09:00", "9 am": "09:00", "9a": "09:00", "12 am": "00:00", "12am": "00:00", "12 pm": "12:00", "14.30": "14:30", "14h30": "14:30", "14h": "14:00", "0:05": "00:05", " 7:15 ": "07:15", "21:00 pm": "21:00", "٩:٣٠": "09:30", "९:३०": "09:30" };
  for (const [typed, time] of Object.entries(times)) assert.equal(readTime(typed, english), time, typed);
  for (const wrong of ["", "24:00", "9:75", "noon", "9:3", "12345", "21 am", "9 xm", "-9", "9:30:15"]) assert.equal(readTime(wrong, english), "", wrong);
});

test("what the field shows, it reads again: in every language, with 12 and 24 hours", () => {
  for (const language of ["en-US", "en-GB", "en-IN", "es-ES", "es-MX", "ar-EG", "ar-SA", "ta-IN", "hi-IN", "bg", "th", "fi", "ko", "ja", "zh-TW", "fa-IR"]) for (const hour12 of [true, false, undefined]) {
    for (const time of ["00:00", "00:30", "09:05", "12:00", "12:45", "13:00", "23:59"]) assert.equal(readTime(showTime(time, { language, hour12 }), { language }), time, `${language} ${hour12} ${time}`);
  }
  assert.deepEqual([showTime("23:30", english), showTime("09:05", { language: "en-US", hour12: false }).padStart(5, "0")], ["11:30 PM", "09:05"]);
});

test("digits typed into the field become that time, and the page is told once it is understood", () => {
  const input = new Input("09:00"), field = timeField(input, english), seen = [];
  input.addEventListener("change", () => seen.push(field.value));
  assert.equal(input.value, "9:00 AM");
  assert.equal(input.type("1130p"), "11:30 PM");
  assert.equal(input.type("10"), "10:00 PM", "an evening stays an evening");
  assert.equal(input.type("8 am"), "8:00 AM");
  assert.deepEqual(seen, ["23:30", "22:00", "08:00"]);
});

test("what is no time stays as typed and is marked, never changed to another time", () => {
  const input = new Input("09:00"), field = timeField(input, english);
  assert.deepEqual([input.type("9:75"), field.value, input.attributes["aria-invalid"]], ["9:75", "", "true"]);
  field.refuse();
  assert.equal(input.focused, 1);
  input.type("9:45");
  assert.deepEqual([field.value, input.attributes["aria-invalid"]], ["09:45", "false"]);
});

test("without a choice of the page the person's own clock setting decides, and what is being typed stays", async () => {
  const rpc = async (method, { name }) => { assert.deepEqual([method, name], ["OSConfigurationRpc.getSettings", "locale"]); return { use24h: true }; };
  const input = new Input("21:30"), typing = new Input("21:30"), field = timeField(input, { language: "en-US", rpc });
  timeField(typing, { language: "en-US", rpc }); typing.value = "7";
  assert.equal(input.value, "9:30 PM");
  await new Promise((done) => setTimeout(done));
  assert.deepEqual([input.value, field.value, field.example().padStart(5, "0"), typing.value], ["21:30", "21:30", "09:30", "7"]);
});

test("a time without am or pm is the same one before and after the field is left", () => {
  const input = new Input("21:00"), field = timeField(input, { language: "en-US", hour12: true });
  input.value = "9"; assert.equal(field.value, "21:00");
  input.press("ArrowUp"); assert.equal(field.value, "21:15");
  input.value = "10:30 am"; assert.equal(field.value, "10:30");
});

test("the arrow keys go to the next and the last quarter of an hour", () => {
  const input = new Input("23:50"), field = timeField(input, { language: "en-GB", hour12: false });
  input.press("ArrowUp"); assert.equal(field.value, "00:00");
  input.press("ArrowDown"); assert.equal(field.value, "23:45");
  field.value = "09:10"; input.press("ArrowDown"); assert.equal(field.value, "09:00");
});

test("no page uses the engine's own time field: typed digits stay in its hours", () => {
  const found = [], skip = new Set(["node_modules", "vendor", "vendors", "dist", "tests"]);
  const look = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!skip.has(entry.name)) look(full); }
    else if (/\.(?:m?js|html)$/u.test(entry.name) && /type\s*[=:]\s*\\?["'`]time["'`\\]/u.test(fs.readFileSync(full, "utf8"))) found.push(path.relative(APPS, full));
  } };
  for (const app of fs.readdirSync(APPS)) { const client = path.join(APPS, app, "src/client"); if (fs.existsSync(client)) look(client); }
  assert.deepEqual(found, [], "use timeField from @appmage/app-sdk/time-field");
});
