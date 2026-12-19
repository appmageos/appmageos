import process from "node:process";
import { ProjectWorkspaceStore } from "../../src/server/projects/ProjectWorkspaceStore.js";

const [dataRoot, runtimeRoot, projectId, taskId, revision, title] = process.argv.slice(2);
const store = new ProjectWorkspaceStore({ dataRoot, runtimeRoot, lockTimeoutMs: 3000 });

try {
  const result = await store.updateTask(projectId, taskId, { title }, { ifMatch: revision });
  process.stdout.write(`${JSON.stringify({ ok: true, revision: result.revision, title: result.metadata.title })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`);
  process.exitCode = 2;
}
