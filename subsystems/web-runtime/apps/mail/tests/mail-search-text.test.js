// The advanced search writes what a person could type (docs/usage.md R7).
import test from "node:test";
import assert from "node:assert/strict";
import { searchText } from "../src/client/searchText.js";

test("several words of one field stay together, and every word to leave out has its minus", () => {
  assert.equal(searchText({ from: "Ada Lovelace", subject: "the \"plan\"", has: 'boiler "two words"', without: 'draft "old one"', everywhere: true }), 'from:"Ada Lovelace" subject:"the plan" boiler "two words" -draft -"old one" in:all');
});

test("files, sizes and days", () => {
  assert.equal(searchText({ cc: "bob@example.test", filename: "invoice.pdf", larger: "5M", files: true, unread: true, starred: true, within: "1w", until: "2026-03-10" }), "cc:bob@example.test filename:invoice.pdf larger:5M has:attachment is:unread is:starred after:2026-03-03");
  assert.equal(searchText({ everywhere: true, from: "  " }), "", "nothing asked, nothing searched");
});
