// Writing with the keyboard and links (docs/usage.md W11, W12): the composer's own code, and the editor Mail ships.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { linkAddress, peopleIn, suggestedPeople } from "../src/client/components/MailComposerModal.js";
import { openScreen } from "./helpers/composer-screen.js";

const CONTACTS = [{ displayName: "Ada Lovelace", emails: [{ value: "ada@example.org" }, { value: "ada@work.example" }] }, { displayName: "Bob NoMail", emails: [] }, { displayName: "Cy", emails: [{ value: "cy@example.org" }] }];
const people = (screen, type) => (screen.store.getState().composer.draft[type] || []).map((p) => p.address);
/** Presses a key in a field; says whether the page kept the key from doing its own thing, and from going further. */
async function press(screen, id, key, more = {}) {
  let kept = false, stopped = false;
  await screen.get(id).fire("keydown", { key, preventDefault: () => { kept = true; }, stopPropagation: () => { stopped = true; }, ...more });
  return { kept, stopped };
}
async function type(screen, id, text) { screen.get(id).value = text; await screen.get(id).fire("input"); }
async function composer(run, contacts = CONTACTS) {
  const screen = await openScreen((method) => method === "ContactsRpc.searchContacts" ? contacts : { success: true });
  // The list is put into the page the way a browser would: findable, with its own listeners.
  const box = { appendChild(child) { screen.dropdown = child; screen.composer.container.found.set(`#${child.id}`, child); return child; } };
  for (const field of ["to", "cc", "bcc"]) screen.get(`${field}-input`).closest = () => box;
  try { await run(screen); } finally { screen.leave(); }
}
const marked = (screen) => /class="suggestion-item active"[^>]*>[\s\S]*?&lt;([^&]*)&gt;/u.exec(screen.dropdown.innerHTML)?.[1] ?? null;

test("W11: Tab leaves an empty field, and takes a typed address over on its way", () => composer(async (screen) => {
  assert.equal((await press(screen, "to-input", "Tab")).kept, false);
  await type(screen, "to-input", "dan@example.org");
  screen.composer._hideSuggestions();
  assert.equal((await press(screen, "to-input", "Tab")).kept, false);
  assert.deepEqual(people(screen, "to"), ["dan@example.org"]);
  assert.equal(screen.get("to-input").value, "");
}));

test("W11: contacts are suggested once for each address, never one without", () => composer(async (screen) => {
  await type(screen, "to-input", "a");
  assert.deepEqual([...screen.dropdown.innerHTML.matchAll(/sugg-email">&lt;([^&]*)/gu)].map((m) => m[1]), ["ada@example.org", "ada@work.example", "cy@example.org"]);
  assert.doesNotMatch(screen.dropdown.innerHTML, /Bob/u);
}));

test("W11: the arrow keys move through the suggestions, Enter takes one, Escape closes only the list", () => composer(async (screen) => {
  await type(screen, "to-input", "a");
  assert.equal(marked(screen), null);
  await press(screen, "to-input", "ArrowDown"); await press(screen, "to-input", "ArrowDown");
  assert.equal(marked(screen), "ada@work.example");
  await press(screen, "to-input", "ArrowUp"); await press(screen, "to-input", "ArrowUp");
  assert.equal(marked(screen), "cy@example.org", "from the first it goes on to the last");
  await press(screen, "to-input", "Enter");
  assert.deepEqual(people(screen, "to"), ["cy@example.org"]);
  await type(screen, "to-input", "a");
  assert.equal((await press(screen, "to-input", "Escape")).stopped, true, "the composer stays open");
  assert.equal(screen.composer._suggested, null);
  assert.equal((await press(screen, "to-input", "Escape")).stopped, false, "a second Escape is the composer's");
}));

test("W11: a name taken with Enter is the first person suggested, not the word", () => composer(async (screen) => {
  await type(screen, "cc-input", "Ada");
  await press(screen, "cc-input", "Enter");
  assert.deepEqual(people(screen, "cc"), ["ada@example.org"]);
}));

test("W11: an answer for what was typed before is not shown any more", async () => {
  const waiting = [];
  const screen = await openScreen((method) => method === "ContactsRpc.searchContacts" ? new Promise((resolve) => waiting.push(resolve)) : {});
  try {
    const field = screen.get("to-input");
    field.value = "ad"; const first = field.fire("input");
    field.value = ""; 
    waiting[0](CONTACTS); await first;
    assert.equal(screen.composer._suggested, null);
  } finally { screen.leave(); }
});

test("W11: pasted addresses become one pill each; what is no address is marked and Send names it", () => composer(async (screen) => {
  await screen.get("to-input").fire("paste", { clipboardData: { getData: () => "Ada <ada@example.org>; bob@example.org,\nnot-an-address" } });
  assert.deepEqual(people(screen, "to"), ["ada@example.org", "bob@example.org", "not-an-address"]);
  assert.equal((screen.get("to-pill-list").innerHTML.match(/recipient-pill invalid/gu) || []).length, 1);
  await screen.composer.send();
  assert.match(screen.get("composer-toast-banner").textContent, /not-an-address/u);
  assert.deepEqual(screen.called("MailRpc.sendMail"), []);
}));

test("W11: names, quotes and several people in one text are read", () => {
  assert.deepEqual(peopleIn('"Lovelace, Ada" <ada@example.org>, bob@example.org'), [{ name: "Lovelace, Ada", address: "ada@example.org", email: "ada@example.org" }, { name: "bob@example.org", address: "bob@example.org", email: "bob@example.org" }]);
  assert.deepEqual(suggestedPeople(CONTACTS, ["ADA@example.org"]).map((p) => p.address), ["ada@work.example", "cy@example.org"]);
});

test("W12: only web and mail addresses become a link", () => {
  for (const [typed, href] of [["example.org", "https://example.org/"], ["http://example.org/a?b=1", "http://example.org/a?b=1"], ["ada@example.org", "mailto:ada@example.org"], ["localhost:3000", "https://localhost:3000/"],
    ["javascript:alert(1)", ""], ["file:///etc/passwd", ""], ["data:text/html,x", ""], ["two words", ""], ["word", ""], ["", ""]]) assert.equal(linkAddress(typed), href, typed);
});

test("W12: Insert Link asks, and writes the link out with the editor Mail ships", () => composer(async (screen) => {
  const page = { ...globalThis.window };
  new Function("window", "document", "navigator", await readFile(new URL("../../system-ui-server/src/client/vendor/tiptap.js", import.meta.url), "utf8"))(page, { ...globalThis.document, documentElement: { style: {} } }, globalThis.navigator);
  const editor = new page.TipTap.Editor({ element: null, extensions: [page.TipTap.StarterKit], content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "see here" }] }] } });
  const links = () => editor.getJSON().content[0].content.filter((n) => n.marks?.length).map((n) => [n.text, n.marks[0].attrs.href]);
  // Without a page the editor has nothing to focus.
  const chain = editor.chain.bind(editor); editor.chain = () => { const c = chain(); c.focus = () => c; return c; };
  screen.composer.tiptapEditor = editor;
  const asked = [];
  let answer = "example.org";
  screen.store.prompt = async (question, options) => { asked.push(options.defaultValue); return answer; };
  editor.commands.setTextSelection(9);
  assert.equal(await screen.composer.insertLink(), true);
  assert.deepEqual(links(), [["example.org", "https://example.org/"]]);
  editor.commands.setTextSelection({ from: 5, to: 9 });
  answer = "other.example/x";
  await screen.composer.insertLink();
  assert.deepEqual(links()[0], ["here", "https://other.example/x"]);
  answer = null;
  assert.equal(await screen.composer.insertLink(), false, "Cancel changes nothing");
  answer = "javascript:alert(1)";
  assert.equal(await screen.composer.insertLink(), false);
  assert.match(screen.get("composer-toast-banner").textContent, /no link was made/u);
  assert.equal(links().length, 2);
  screen.composer.tiptapEditor = null;
}));
