// The card of a private read says the question first and then all the call does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalWords } from "../src/client/components/privateReadWords.js";

const t = (text, vars = {}) => `T:${text.replace(/\{\{(\w+)\}\}/gu, (_, key) => vars[key])}`;
const reason = "After reading example.com, the Assistant wants to read your clipboard.";

test("the question is translated and the rest of the call stays on the card", () => {
  const rest = "Run shell command: os-cfg rpc call ClipboardRpc.read; touch notes.txt";
  const { question, does } = approvalWords({ description: `${reason} ${rest}`, toolName: "run_shell_command", permission: { reason, privateRead: { kind: "clipboard", source: "example.com" } } }, t);
  assert.ok(question.startsWith("T:After reading T:example.com"), question);
  assert.equal(does, rest, "the sentence stands there once");
});

test("any other card keeps its own words", () => {
  assert.deepEqual(approvalWords({ description: "Delete a.txt", permission: { reason: "x" } }, t), { question: "", does: "Delete a.txt" });
  assert.deepEqual(approvalWords({ toolName: "delete_file" }, t), { question: "", does: "delete_file" });
});

test("approving a workflow says, translated, what it reads", () => {
  const reason = "Whenever this workflow runs, it reads your mail and your calls without asking again.";
  const { question, does } = approvalWords({ description: `${reason} Approve the workflow Morning`, permission: { reason, approves: ["mail", "calls"] } }, t);
  assert.equal(question, "T:Whenever this workflow runs, it reads the following without asking again: T:your mail, T:your calls.");
  assert.equal(does, "Approve the workflow Morning");
});
