import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { semanticGuideExampleFindings } from "../../../../../scripts/lib/check-agent-semantic-guide-examples.mjs";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(testDirectory, "../../../../../");
const cliPath = path.join(testDirectory, "../src/bin/os-cfg.js");
const docsRoot = path.join(repositoryRoot, "project/docs/ai-agent");
const contractsRoot = path.join(repositoryRoot, "project/agent-contracts/generated");

test("agent guide semantic examples reject stale IDs without treating filenames or unknown namespaces as commands", () => {
  const known = ["text-editor.find", "text-editor.append-plain-text", "document.save"];
  assert.deepEqual(semanticGuideExampleFindings("Use `text-editor.find`, `document.save` and `source-assisted-operation.md`.", known), []);
  assert.deepEqual(semanticGuideExampleFindings("Use `text-editor.old-find` or `text-editor.old-find`.", known), ["text-editor.old-find"]);
  assert.deepEqual(semanticGuideExampleFindings("The shell syntax is `os-cfg ui -h`; docs live in `manifest.json`.", known), []);
  assert.deepEqual(semanticGuideExampleFindings("Read `agent.system`; invoke `agent.sidebar.filter.set`.", ["agent.sidebar.filter.set"], { topicIds: ["agent.system"] }), []);
  assert.deepEqual(semanticGuideExampleFindings("Use `agent.missing`.", ["agent.sidebar.filter.set"], { topicIds: ["agent.system"] }), ["agent.missing"]);
});

function runCli(args) {
  return new Promise(resolve => {
    const env = { ...process.env, APPMAGE_AGENT_DOCS_ROOT: docsRoot, APPMAGE_AGENT_CONTRACTS_ROOT: contractsRoot };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn("bun", [cliPath, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

test("os-cfg docs lists topics without loading document bodies", async () => {
  const result = await runCli(["docs", "list", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  assert.equal(document.schemaVersion, 1);
  assert.ok(document.topics.some(topic => topic.id === "agent.automation"));
  assert.ok(!result.stdout.includes("# UI and RPC automation"));
});

test("os-cfg docs reads a manifest topic and refuses arbitrary paths", async () => {
  const result = await runCli(["docs", "show", "agent.source", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  assert.equal(document.topic.path, "source-assisted-operation.md");
  assert.match(document.content, /Source-assisted AppMageOS operation/u);

  const refused = await runCli(["docs", "show", "../../etc/passwd", "--json"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /Unknown AppMageOS agent documentation topic/u);
});

test("os-cfg docs search returns bounded source locations", async () => {
  const result = await runCli(["docs", "search", "Wayland", "--limit", "3", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  assert.ok(document.matches.length >= 1 && document.matches.length <= 3);
  assert.ok(document.matches.every(match => match.topicId && match.path && match.line > 0));
});

test("os-cfg docs exposes focused source maps", async () => {
  const result = await runCli(["docs", "sources", "agent.automation", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout);
  assert.equal(document.topic.id, "agent.automation");
  assert.ok(document.sources.some(source => source.path.endsWith("UiControllerService.js")));
  assert.ok(document.roots.some(root => root.id === "system-ui"));
});

test("os-cfg contracts provides bounded discovery and exact descriptions", async () => {
  const search = await runCli(["contracts", "search", "listWindows", "--limit", "2", "--json"]);
  assert.equal(search.code, 0, search.stderr);
  const matches = JSON.parse(search.stdout).matches;
  assert.ok(matches.length <= 2);
  assert.ok(matches.some(match => match.id === "DesktopWindowRpc.listWindows"));

  const describe = await runCli(["contracts", "describe", "rpc:DesktopWindowRpc.listWindows", "--json"]);
  assert.equal(describe.code, 0, describe.stderr);
  const contract = JSON.parse(describe.stdout);
  assert.equal(contract.kind, "rpc");
  assert.equal(contract.method, "listWindows");
  assert.match(contract.description, /tracked desktop windows/u);
});

test("os-cfg contracts returns one generated app manifest with co-located guidance", async () => {
  const result = await runCli(["contracts", "app", "org.appmage.Settings", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const app = JSON.parse(result.stdout);
  assert.equal(app.id, "org.appmage.Settings");
  assert.equal(app.launch.route, "/settings");
  assert.ok(app.routes.some(route => route.path === "/settings"));
  assert.ok(app.views.some(view => view.id === "wifi"));
  assert.deepEqual(app.controls.find(control => control.id === "wifi.enabled"), {
    id: "wifi.enabled", role: "switch", accessibleName: "Wi-Fi enabled", operation: "set",
    valueSchema: { type: "boolean" }, view: "wifi",
    source: "subsystems/web-runtime/apps/settings/src/client/components/panels/WifiPanel.js"
  });
  assert.equal(app.layouts[0].route, "/settings");
  assert.equal(app.provenance.registry, "subsystems/web-runtime/apps/settings/app.json");
  assert.equal(app.guidance, null, "authored guidance is linked Markdown, not another JSON authority");
  assert.equal(app.docs.format, "markdown");
  assert.match(app.guidanceSource, /settings\/docs\/index\.md$/u);
});

test("representative application contracts retain launch/reuse and semantic command identity", async () => {
  const terminal = JSON.parse((await runCli(["contracts", "app", "org.appmage.Terminal", "--json"])).stdout);
  const editor = JSON.parse((await runCli(["contracts", "app", "org.appmage.TextEditor", "--json"])).stdout);
  assert.equal(terminal.launch.policy, "shared");
  assert.equal(terminal.launch.contextKey, "tab");
  assert.ok(terminal.commands.some(command => command.id === "terminal.new-tab"));
  assert.equal(editor.launch.contextKey, "filePath");
  assert.ok(editor.identity.mimeTypes.includes("text/plain"));
  assert.ok(editor.commands.some(command => command.id === "document.save"));
});

test("peripheral app contracts expose only their explicitly owned System RPCs and honest guidance", async () => {
  const loadApp = async id => {
    const result = await runCli(["contracts", "app", id, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const printQueue = await loadApp("org.appmage.PrintQueue");
  const scanner = await loadApp("org.appmage.Scanner");
  const camera = await loadApp("org.appmage.Camera");
  const screenshot = await loadApp("org.appmage.Screenshot");
  assert.deepEqual([...printQueue.rpc].sort(), ["SystemRpc.getPrinters", "SystemRpc.getPrintJobs", "SystemRpc.getPrintJobSnapshot", "SystemRpc.cancelPrintJob", "SystemRpc.retryPrintJob", "SystemRpc.setPrinterPaused"].sort());
  assert.deepEqual([...scanner.rpc].sort(), ["SystemRpc.getScanners", "SystemRpc.getScannerOptions", "SystemRpc.scanDocument", "SystemRpc.getScanState", "SystemRpc.cancelScan", "SystemRpc.removeScannedPage", "SystemRpc.closeScannedDocument", "SystemRpc.saveScannedPages", "SystemRpc.dropScannedPages", "SystemRpc.getScannedPagePreview"].sort());
  assert.equal(printQueue.rpc.includes("SystemRpc.setHostname"), false);
  assert.equal(scanner.rpc.includes("SystemRpc.setHostname"), false);
  assert.equal(camera.coverage.guidance, "present");
  assert.equal(camera.guidance, null);
  assert.match(await readFile(path.join(repositoryRoot, camera.docs.source), "utf8"), /The microphone is on only while a\s+video is recorded/u);
  assert.equal(screenshot.coverage.guidance, "present");
  assert.equal(screenshot.guidance, null);
  assert.match(await readFile(path.join(repositoryRoot, screenshot.docs.source), "utf8"), /modal capture overlay/u);
  assert.equal(screenshot.launch.route, null);
});

test("Open With and Task Manager discover focused shared RPCs without inheriting unrelated methods", async () => {
  const loadApp = async id => {
    const result = await runCli(["contracts", "app", id, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const openWith = await loadApp("org.appmage.OpenWith");
  const taskManager = await loadApp("org.appmage.TaskManager");
  const draw = await loadApp("org.appmage.Draw");
  const photos = await loadApp("org.appmage.Photos");
  // listWindows: OpenWithModel.windowsFor() confirms the chosen app really opened.
  assert.deepEqual([...openWith.rpc].sort(), ["DesktopAppRegistryRpc.listApps", "DesktopAppRegistryRpc.launchApp", "DesktopAppRegistryRpc.getAssociationsForFile", "DesktopAppRegistryRpc.setFileAssociation", "DesktopWindowRpc.listWindows"].sort());
  assert.deepEqual([...taskManager.rpc].sort(), ["DesktopWindowRpc.performAction", "DesktopWindowRpc.listWindows", "SystemRpc.listStartupApps", "SystemRpc.subscribeSystemMetrics", "SystemRpc.unsubscribeSystemMetrics", "SystemRpc.getSystemMetricsSnapshot", "SystemRpc.killProcess", "SystemRpc.listServices"].sort());
  assert.equal(openWith.rpc.includes("DesktopAppRegistryRpc.refresh"), false);
  assert.equal(taskManager.rpc.includes("SystemRpc.setHostname"), false);
  for (const app of [openWith, taskManager, draw, photos]) assert.equal(app.coverage.guidance, "present");
  assert.equal(openWith.guidance, null); assert.equal(taskManager.guidance, null);
  assert.match(await readFile(path.join(repositoryRoot, openWith.docs.source), "utf8"), /MIME type/u);
  assert.match(await readFile(path.join(repositoryRoot, taskManager.docs.source), "utf8"), /Read current monitoring/u);
});
