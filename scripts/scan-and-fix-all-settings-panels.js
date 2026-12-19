const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");
const printError = (...args) => process.stderr.write(args.map(a => typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a, null, 2))).join(" ") + "\n");
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SETTINGS_DIR = path.join(REPO_ROOT, "subsystems/web-runtime/apps/settings/src/client/components/panels");

const files = fs.readdirSync(SETTINGS_DIR).filter(f => f.endsWith(".js"));
print(`Analyzing ${files.length} settings panel files...`);

const missingInPanels = [];
for (const file of files) {
  const filePath = path.join(SETTINGS_DIR, file);
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split("\n");

  lines.forEach((line, idx) => {
    // Check for hardcoded tags without data-i18n
    const tagMatches = line.match(/<([a-z1-6]+)(?:\s+[^>]*?)?>([^<${}]+)<\/\1>/gi) || [];
    for (const m of tagMatches) {
      if (m.includes("data-i18n")) continue;
      const text = m.replace(/<[^>]+>/g, "").trim();
      const hasAlpha = /[A-Za-z]{2,}/.test(text);
      const isCodeOrVar = text.includes("()") || text.startsWith("--") || text.startsWith("http");
      if (hasAlpha && !isCodeOrVar && text.length > 1 && !text.startsWith("bi bi-")) {
        missingInPanels.push({ file, line: idx + 1, text, match: m });
      }
    }
  });
}

print(`Found ${missingInPanels.length} potentially untranslated elements across settings panels.`);
fs.writeFileSync("/tmp/missing-settings-tokens.json", JSON.stringify(missingInPanels, null, 2), "utf8");
