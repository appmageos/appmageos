// Import and export of bookmarks (B-MARK): the file every browser writes.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser, ElementFixture } from "./helpers/browser-component-fixture.js";
import { readBookmarkFile, writeBookmarkFile, MOST_BOOKMARKS } from "../src/client/BrowserBookmarkFile.js";
import { BookmarksManagerPanel } from "../src/client/components/panels/BookmarksManagerPanel.js";

// As Chrome and Firefox write it: unclosed DT and p, a named bar, a folder in a folder, scripts and feeds between the pages.
const FILE = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE><H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
    <DL><p>
        <DT><A HREF="https://tea.test/?a=1&amp;b=2" ADD_DATE="2" ICON="data:image/png;base64,AA>=">Tea &amp; &#x1F375; caf&eacute;</A>
        <DT><H3>Work</H3>
        <DL><p>
            <DT><H3>Bills</H3>
            <DL><p>
                <DT><A HREF='http://bills.test/'>Bills &lt;2026&gt;</A>
            </DL><p>
            <DT><A HREF="https://desk.test/">Desk</A>
        </DL><p>
    </DL><p>
    <DT><A HREF="javascript:alert(1)">Script</A>
    <DT><A HREF="place:sort=8">Most visited</A>
    <DT><A HREF="https://other.test/"></A>
</DL><p>`;

test("titles, addresses and folders are read; what is no web page is left out", () => {
  const { bookmarks, other } = readBookmarkFile(FILE);
  assert.deepEqual(bookmarks, [
    { title: "Tea & 🍵 caf&eacute;", url: "https://tea.test/?a=1&b=2", folder: "" },
    { title: "Bills <2026>", url: "http://bills.test/", folder: "Work / Bills" },
    { title: "Desk", url: "https://desk.test/", folder: "Work" },
    { title: "https://other.test/", url: "https://other.test/", folder: "" }
  ]);
  assert.equal(other, 2);
});

test("an exported file brings the same bookmarks back", () => {
  const mine = [{ title: "A \"quoted\" <b>", url: "https://a.test/?x=1&y=2", folder: "" }, { title: "B", url: "https://b.test/", folder: "Work / Bills & co" }];
  const back = readBookmarkFile(writeBookmarkFile([...mine, { title: "x", url: "javascript:1", folder: "" }])).bookmarks;
  assert.deepEqual(back.sort((a, b) => a.url.localeCompare(b.url)), mine);
});

const files = (component, content, size = 1000) => { const calls = []; component.rpc = async (method, params) => { calls.push([method, params]); return { content, size, success: true }; }; return calls; };

test("import adds only what is new, says the numbers and keeps it", () => withBrowser(async ({ component, storage }) => {
  component.bookmarks = [{ id: "b", title: "My desk", url: "https://desk.test/", folder: "" }];
  files(component, FILE);
  assert.deepEqual(await component.bookmarkFile.importFrom("/home/u/b.html"), { added: 3, known: 1, other: 2 });
  assert.equal(component.bookmarks[0].title, "My desk", "yours stays as it is");
  const kept = [...storage].find(([key]) => key.endsWith("appmage.browser.bookmarks") || key.includes("browser.bookmarks"))[1];
  assert.ok(kept.includes("bills.test"));
  assert.equal((await component.bookmarkFile.importFrom("/home/u/b.html")).added, 0, "twice brings nothing twice");
}));

test("another file adds nothing and says so", () => withBrowser(async ({ component, owner }) => {
  const said = [];
  owner.AppMageDialog = { request: async options => { said.push(options.message); } };
  files(component, "<html><body>My holiday</body></html>");
  component.defaultPickerFolder = async () => "~";
  component.transients = { destroy() {}, open: async () => ({ closed: Promise.resolve({ action: "confirm", payload: { path: "/home/u/x.html" } }) }) };
  const before = component.bookmarks.length;
  await component.bookmarkFile.askImport();
  assert.equal(component.bookmarks.length, before);
  assert.match(said[0], /^No bookmarks were imported/u);
}));

test("no room to keep them: the bookmarks are as they were", () => withBrowser(async ({ component }) => {
  component.bookmarks = [{ id: "b", title: "Mine", url: "https://mine.test/", folder: "" }];
  files(component, FILE);
  const keep = component.profileStorage.setItem.bind(component.profileStorage);
  component.profileStorage.setItem = (key, value) => { if (value.includes("tea.test")) throw new Error("QuotaExceededError"); return keep(key, value); };
  await assert.rejects(component.bookmarkFile.importFrom("/x.html"));
  assert.deepEqual(component.bookmarks.map(bookmark => bookmark.title), ["Mine"]);
}));

/** Imports through the menu; what the person is told, and which files were read. */
async function told(component, owner, content, size) {
  const said = [], calls = files(component, content, size);
  owner.AppMageDialog = { request: async options => { said.push(options.message); } };
  component.defaultPickerFolder = async () => "~";
  component.transients = { destroy() {}, open: async () => ({ closed: Promise.resolve({ action: "confirm", payload: { path: "/home/u/x.html" } }) }) };
  await component.bookmarkFile.askImport();
  return { said: said[0], read: calls.some(([method]) => method === "FileManagerRpc.readFile") };
}

test("more than the Browser keeps, or a file above 20 MB: nothing is imported, and it says why", () => withBrowser(async ({ component, owner }) => {
  component.bookmarks = [{ id: "b", title: "Mine", url: "https://mine.test/", folder: "" }];
  const many = `<DL><p>${Array.from({ length: MOST_BOOKMARKS }, (_, i) => `<DT><A HREF="https://s${i}.test/">s</A>`).join("\n")}</DL>`;
  assert.match((await told(component, owner, many)).said, /new bookmarks, and there is room for/u);
  const large = await told(component, owner, FILE, 21 * 1024 * 1024);
  assert.match(large.said, /larger than 20 MB/u);
  assert.equal(large.read, false, "not even read");
  assert.equal(component.bookmarks.length, 1);
}));

test("bookmarks that would leave no space for saved tabs are not imported", () => withBrowser(async ({ component, owner }) => {
  component.bookmarks = [{ id: "b", title: "Mine", url: "https://mine.test/", folder: "" }];
  component._saveBookmarks();
  const kept = new Map([["appmage.browser.bookmarks", component.profileStorage.getItem("appmage.browser.bookmarks")]]);
  const used = () => [...kept.values()].join("").length;
  component.profileStorage = { getItem: key => kept.get(key) ?? null, removeItem: key => kept.delete(key), keys: () => [],
    setItem: (key, value) => { if (used() - (kept.get(key)?.length || 0) + value.length > 1_000_000) throw new Error("QuotaExceededError"); kept.set(key, value); } };
  const long = `<DL><p>${Array.from({ length: 400 }, (_, i) => `<DT><A HREF="https://s${i}.test/${"x".repeat(1500)}">s</A>`).join("\n")}</DL>`;
  assert.match((await told(component, owner, long)).said, /need more space/u);
  assert.deepEqual([component.bookmarks.length, [...kept.keys()]], [1, ["appmage.browser.bookmarks"]]);
  assert.match((await told(component, owner, FILE)).said, /^New bookmarks/u, "a small one still goes in");
}));

test("the Assistant's commands do the same", () => withBrowser(async ({ component }) => {
  component.bookmarks = [];
  const calls = files(component, FILE);
  assert.equal((await component.importBrowserBookmarks({ filePath: "/home/u/b.html" })).result.added, 4);
  assert.equal((await component.exportBrowserBookmarks({ filePath: "/home/u/out.html" })).result.count, 4);
  assert.deepEqual(calls.map(([method]) => method), ["FileManagerRpc.getFileMetadata", "FileManagerRpc.readFile", "FileManagerRpc.writeFile"]);
}));

test("the manager offers both, draws 200 at first, and a private window offers no import", () => {
  const prior = globalThis.document;
  globalThis.document = { createTextNode: data => ({ data }) };
  try {
    const sent = [], container = new ElementFixture();
    const el = (tag, _class = "", text = "") => Object.assign(new ElementFixture(tag), { textContent: text });
    const host = { container, el, t: key => key, interact: action => sent.push(action), button: (_class, label, press) => Object.assign(el("button", "", label), { label, press }) };
    const all = node => [node, ...(node.children || []).flatMap(all)];
    const button = label => all(container).find(node => node.label === label);
    const removes = () => all(container).filter(node => node.label === "Remove").length;
    const bookmarks = Array.from({ length: 450 }, (_, i) => ({ id: `b${i}`, title: "t", url: `https://s${i}.test`, folder: i % 2 ? "Work" : "" }));
    new BookmarksManagerPanel(host).render({ bookmarks });
    button("Import…").press(); button("Export…").press();
    assert.deepEqual(sent, ["import", "export"]);
    assert.equal(removes(), 200);
    button("Show more").press(); assert.equal(removes(), 400);
    button("Show more").press(); assert.equal(removes(), 450);
    assert.equal(button("Show more"), undefined);
    container.replaceChildren();
    new BookmarksManagerPanel(host).render({ bookmarks: [], incognito: true, syncProblem: "TOO_MANY" });
    assert.ok(all(container).some(node => node.textContent?.startsWith("Your bookmarks are not syncing")));
    assert.equal(button("Import…"), undefined);
  } finally { globalThis.document = prior; }
});
