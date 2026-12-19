import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(testDirectory, "../src/bin/os-cfg.js");

function runCli(args) {
  return new Promise(resolve => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn("bun", [cliPath, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

test("os-cfg commands emits a versioned complete command inventory", async () => {
  const result = await runCli(["commands", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  assert.equal(document.schemaVersion, 1);
  assert.equal(document.command, "os-cfg");
  assert.ok(document.commands.some(command => command.path === "ui batch"));
  assert.ok(document.commands.some(command => command.path === "rpc call"));
  assert.ok(document.commands.some(command => command.path === "commands"));
  assert.ok(document.commands.some(command => command.path === "projects task update"));
  assert.ok(document.commands.some(command => command.path === "projects schema"));
  assert.ok(document.commands.some(command => command.path === "projects context"));
  assert.ok(document.commands.some(command => command.path === "projects commands"));
  assert.ok(document.commands.some(command => command.path === "projects doc search"));
  assert.ok(document.commands.some(command => command.path === "automate describe"));
  assert.ok(document.commands.some(command => command.path === "create capabilities"));
  assert.ok(document.commands.some(command => command.path === "create schema"));
  assert.ok(document.commands.some(command => command.path === "create inventory"));
  assert.ok(document.commands.some(command => command.path === "create doctor"));
  const rpcCall = document.commands.find(command => command.path === "rpc call");
  assert.ok(rpcCall.arguments.some(argument => argument.name === "method" && argument.required));
  assert.ok(rpcCall.options.some(option => option.long === "--timeout"));
});

test("os-cfg UI surfaces declares its JSON output contract", async () => {
  const result = await runCli(["commands", "--category", "ui", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  const surfaces = document.commands.find(command => command.path === "ui surfaces");
  assert.ok(surfaces.options.some(option => option.long === "--json"));
  const help = await runCli(["ui", "surfaces", "--json", "--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /--json/);
  assert.match(help.stdout, /--compact/);
  const invalid = await runCli(["ui", "surfaces", "--not-a-real-option"]);
  assert.notEqual(invalid.code, 0);
  assert.match(invalid.stderr, /unknown option/);
});

test("os-cfg automate discovery and exact-plan execution are explicit and filterable", async () => {
  const result = await runCli(["commands", "--category", "automate", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  assert.ok(document.commands.some(command => command.path === "automate capabilities"));
  assert.ok(document.commands.some(command => command.path === "automate schema"));
  assert.ok(document.commands.some(command => command.path === "automate search"));
  assert.ok(document.commands.some(command => command.path === "automate plan"));
  assert.ok(document.commands.some(command => command.path === "automate run"));
  assert.ok(document.commands.some(command => command.path === "automate execution-doctor"));
  assert.ok(document.commands.some(command => command.path === "automate cancel"));
  assert.ok(document.commands.some(command => command.path === "automate execution"));
  assert.ok(document.commands.some(command => command.path === "automate history"));
  const list = document.commands.find(command => command.path === "automate list");
  assert.ok(list.options.some(option => option.long === "--namespace"));
  assert.ok(list.options.some(option => option.long === "--effect"));
});

test("os-cfg projects discovery exposes revision and dry-run guards", async () => {
  const result = await runCli(["commands", "--category", "projects", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  const update = document.commands.find(command => command.path === "projects task update");
  assert.ok(update.options.some(option => option.long === "--if-match"));
  assert.ok(update.options.some(option => option.long === "--dry-run"));
  assert.ok(document.commands.some(command => command.path === "projects task claim"));
  assert.ok(document.commands.some(command => command.path === "projects task release"));
  assert.ok(document.commands.some(command => command.path === "projects task archive"));
  assert.ok(document.commands.some(command => command.path === "projects task comment add"));
  assert.ok(document.commands.some(command => command.path === "projects task comment list"));
  assert.ok(document.commands.some(command => command.path === "projects attachment add"));
  assert.ok(document.commands.some(command => command.path === "projects attachment show"));
  assert.ok(document.commands.some(command => command.path === "projects attachment remove"));
  assert.ok(document.commands.some(command => command.path === "projects source list"));
  assert.ok(document.commands.some(command => command.path === "projects source locate"));
  const sourceRead = document.commands.find(command => command.path === "projects source read");
  assert.ok(sourceRead.options.some(option => option.long === "--line-count"));
  assert.ok(document.commands.some(command => command.path === "projects source search"));
  const list = document.commands.find(command => command.path === "projects task list");
  assert.ok(list.options.some(option => option.long === "--include-archived"));
  assert.ok(list.options.some(option => option.long === "--cursor"));
  assert.ok(list.options.some(option => option.long === "--limit"));
  const documentList = document.commands.find(command => command.path === "projects doc list");
  assert.ok(documentList.options.some(option => option.long === "--source"));
  assert.ok(document.commands.every(command => command.path === "projects" || command.path.startsWith("projects ")));
});

test("os-cfg commands filters one category and rejects unknown categories", async () => {
  const result = await runCli(["commands", "--category", "media", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  assert.equal(document.category, "media");
  assert.ok(document.commands.length > 1);
  assert.ok(document.commands.every(command => command.path === "media" || command.path.startsWith("media ")));

  const missing = await runCli(["commands", "--category", "not-real", "--json"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /Unknown os-cfg category/u);
});
