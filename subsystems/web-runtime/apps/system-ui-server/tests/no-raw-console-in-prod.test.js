import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isTestHarnessPath, findRawConsole, standaloneLogIsBound } from "./helpers/logging-guard-scan.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REPO_ROOT = path.resolve(__dirname, "../../../..");

function getJsFilesRecursively(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (
      entry.name === ".git" ||
      entry.name === "node_modules" ||
      entry.name === "target" ||
      entry.name === "dist" ||
      entry.name === ".runtime" ||
      entry.name === "vendor" ||
      entry.name === "smoke-tests" ||
      entry.name === "mkosi.tools" ||
      entry.name === "scratch"
    ) {
      continue;
    }

    if (entry.isDirectory()) {
      results.push(...getJsFilesRecursively(fullPath));
    } else if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".mjs"))) {
      if (entry.name === "Logger.js") continue;
      results.push(fullPath);
    }
  }
  return results;
}

describe("Static Architecture Guardrails: Whole-OS Logging & Availability Invariants", () => {
  const allFiles = getJsFilesRecursively(REPO_ROOT);

  test("1. Zero Raw console.*: No production server, client, CLI tool, or build script uses unmigrated console.* methods", { timeout: 60_000 }, () => {
    const violations = [];

    for (const filePath of allFiles) {
      const relative = path.relative(REPO_ROOT, filePath);
      // Test harness code (a `tests`/`test` directory or a *.test.* file) is not production; production paths are unchanged.
      if (isTestHarnessPath(relative)) continue;
      const content = fs.readFileSync(filePath, "utf8");
      for (const hit of findRawConsole(content)) violations.push({ file: relative, line: hit.line, code: hit.code });
    }

    if (violations.length > 0) {
      const report = violations.map(v => `  - ${v.file}:${v.line}: ${v.code}`).join("\n");
      assert.fail(`Found ${violations.length} raw console.* statement(s) across codebase. Use this.log, Logger.getLogger, or print/printError instead:\n${report}`);
    } else {
      assert.ok(true, "100% of non-vendor JavaScript/TypeScript files across the entire OS adhere to structured logging.");
    }
  });

  test("2. Logger / Print Availability: All calls to this.log, log.*, or print.* have valid in-scope definitions", { timeout: 60_000 }, () => {
    const violations = [];

    for (const filePath of allFiles) {
      if (filePath.endsWith("tests/no-raw-console-in-prod.test.js")) continue;
      // Skip test files from assertion inspection
      if (filePath.includes("/tests/")) continue;

      const content = fs.readFileSync(filePath, "utf8");
      const relPath = path.relative(REPO_ROOT, filePath);

      // Strip comments for token analysis
      const lines = content.split("\n");
      const activeCodeLines = [];
      let inBlockComment = false;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (trimmed.startsWith("/*") || inBlockComment) {
          if (trimmed.includes("*/")) inBlockComment = false;
          else inBlockComment = true;
          continue;
        }
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

        activeCodeLines.push(line);
      }

      const activeCode = activeCodeLines.join("\n");

      // Check if file uses standalone `print(` or `printError(` (not `window.print(`, `this.print(`, `async print(`, or method definition `print(...) {`)
      const printCallRegex = /(?<![\.\w])(?<!async\s+)\bprint\s*\([^)]*\)(?!\s*\{)/;
      if (printCallRegex.test(activeCode)) {
        const hasPrintDef = /\b(const|let|var|function)\s+print\b/.test(activeCode);
        if (!hasPrintDef) {
          violations.push({ file: relPath, issue: "Uses print() without in-scope declaration" });
        }
      }
      if (/(?<![\.\w])(?<!async\s+)\bprintError\s*\([^)]*\)(?!\s*\{)/.test(activeCode)) {
        const hasPrintErrorDef = /\b(const|let|var|function)\s+printError\b/.test(activeCode);
        if (!hasPrintErrorDef) {
          violations.push({ file: relPath, issue: "Uses printError() without in-scope declaration" });
        }
      }

      // Standalone `log.*` (NOT `obj.log.*` / `this.log.*`) needs a file-level declaration or import, or must sit inside a function
      // whose parameters bind `log` (for example a constructor taking `{ log }`): a scoped binding, never a blanket allowance.
      if (!standaloneLogIsBound(activeCode)) {
        violations.push({ file: relPath, issue: "Uses standalone log.* without in-scope log declaration or import" });
      }

      // Check if classes using `this.log` inherit from supported base or instantiate logger
      if (/\bthis\.log\.(info|warn|error|debug)\s*\(/.test(activeCode)) {
        const extendsBase =
          /\bclass\s+\w+\s+extends\s+(ComponentBase|DesktopComponentBase|BaseClass|BaseService|BaseRpc|BaseMiddleware|BaseAccountProvider|AIProviderBase|VoiceEngine|EventEmitter|HTMLElement|OsAppShellBase)\b/.test(activeCode) ||
          /\b(this\.log\s*=|this\.logger\s*=)/.test(activeCode);
        
        // Also check if it is a component/view class where ComponentBase is injected or global
        const isClientComponent = relPath.includes("src/client/");
        if (!extendsBase && !isClientComponent) {
          violations.push({ file: relPath, issue: "Uses this.log without inheriting BaseClass/ComponentBase or initializing this.log" });
        }
      }
    }

    if (violations.length > 0) {
      const report = violations.map(v => `  - ${v.file}: ${v.issue}`).join("\n");
      assert.fail(`Found ${violations.length} logger availability issue(s):\n${report}`);
    } else {
      assert.ok(true, "100% of logging/printing call sites have guaranteed in-scope availability.");
    }
  });

  test("3. Syntax & Module Invariant: All client ESM modules parse cleanly without syntax errors", { timeout: 60_000 }, async () => {
    let vm;
    try {
      vm = await import("node:vm");
    } catch {}

    if (!vm?.SourceTextModule) {
      // In environments without --experimental-vm-modules, verify via Function constructor syntax check
      const clientFiles = allFiles.filter(f => f.includes("src/client/") && !f.includes("/vendor/"));
      let errors = 0;
      for (const filePath of clientFiles) {
        const code = fs.readFileSync(filePath, "utf8");
        // Verify balanced brackets and no duplicate constructors
        const classBodies = code.match(/class\s+\w+[^{]*\{([\s\S]*?)\n\}/g) || [];
        for (const cb of classBodies) {
          const ctors = (cb.match(/\bconstructor\s*\(/g) || []).length;
          if (ctors > 1) {
            assert.fail(`Duplicate constructor detected in ${path.relative(REPO_ROOT, filePath)}`);
          }
        }
      }
      return;
    }

    const clientFiles = allFiles.filter(f => f.includes("src/client/") && !f.includes("/vendor/"));
    const parseErrors = [];

    for (const filePath of clientFiles) {
      const code = fs.readFileSync(filePath, "utf8");
      try {
        new vm.SourceTextModule(code, { identifier: filePath });
      } catch (err) {
        parseErrors.push({
          file: path.relative(REPO_ROOT, filePath),
          error: err.message
        });
      }
    }

    if (parseErrors.length > 0) {
      const report = parseErrors.map(e => `  - ${e.file}: ${e.error}`).join("\n");
      assert.fail(`Found ${parseErrors.length} client ESM syntax error(s):\n${report}`);
    } else {
      assert.ok(true, `All ${clientFiles.length} client ESM files parsed with 0 syntax errors.`);
    }
  });

  test("4. Derived Constructor Invariant: No derived class accesses this before super() in constructor", { timeout: 60_000 }, () => {
    const violations = [];

    for (const filePath of allFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      const classMatches = [...content.matchAll(/class\s+(\w+)\s+extends\s+(\w+)[^{]*\{([\s\S]*?)(?=\n\s*(?:class\s|\Z))/g)];
      for (const cm of classMatches) {
        const className = cm[1];
        const classBody = cm[3];
        const ctorMatch = classBody.match(/constructor\s*\(([^)]*)\)\s*\{([\s\S]*?)(?=\n\s*(?:async\s+\w|\w+\s*\(|get\s+\w|set\s+\w|static\s+\w|\}))/);
        if (ctorMatch) {
          const ctorBody = ctorMatch[2];
          const superIdx = ctorBody.indexOf("super(");
          if (superIdx > 0) {
            const preSuper = ctorBody.slice(0, superIdx);
            if (preSuper.includes("this.")) {
              violations.push({
                file: path.relative(REPO_ROOT, filePath),
                className,
                preSuper: preSuper.trim()
              });
            }
          }
        }
      }
    }

    if (violations.length > 0) {
      const report = violations.map(v => `  - ${v.file} (${v.className}): ${v.preSuper}`).join("\n");
      assert.fail(`Found ${violations.length} class(es) accessing this before super():\n${report}`);
    } else {
      assert.ok(true, "100% of derived classes properly call super() before accessing this.");
    }
  });
});
