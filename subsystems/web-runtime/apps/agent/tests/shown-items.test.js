// What the Assistant showed on the voice card also appears in the full conversation.
import test from "node:test";
import assert from "node:assert/strict";
import { shownFromActivity, shownItemsHtml } from "../src/client/components/shownItems.js";

test("only executed show calls render, with the server's bounds and nothing unescaped", () => {
  const activity = [
    { toolName: "show", outcome: "executed", args: { kind: "list", title: "Options", items: ["a<b", "c"] } },
    { toolName: "show", outcome: "denied", args: { kind: "text", title: "No", text: "x" } },
    { toolName: "read_file", outcome: "executed", args: { path: "/etc/x" } },
    { toolName: "show", outcome: "executed", args: { kind: "link", title: "Bad", url: "javascript:alert(1)" } },
    { toolName: "show", outcome: "executed", args: { kind: "link", title: "Docs", url: "https://example.org/a?b=1" } },
    { toolName: "show", outcome: "executed", args: { kind: "file", title: "Rel", path: "notes.txt" } },
  ];
  const items = shownFromActivity(activity);
  assert.deepEqual(items.map((i) => i.title), ["Options", "Docs"]);
  const html = shownItemsHtml(items);
  assert.match(html, /<li>a&lt;b<\/li>/u);
  assert.match(html, /data-kind="link" data-target="https:\/\/example.org\/a\?b=1"/u);
  assert.doesNotMatch(html, /javascript:/u);
  assert.equal(shownItemsHtml(shownFromActivity(undefined)), "");
});

test("a shown picture from the web waits for a click", () => {
  const html = shownItemsHtml(shownFromActivity([{ toolName: "show", outcome: "executed", args: { kind: "image", title: "Chart", url: "https://pics.example/c.png?d=1" } }]));
  assert.doesNotMatch(html, /<img/u);
  assert.match(html, /data-remote-image="https:\/\/pics\.example\/c\.png\?d=1"/u);
});
