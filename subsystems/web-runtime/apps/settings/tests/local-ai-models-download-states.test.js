// Settings → AI Models says "Waiting for the internet connection" while a model download
// pauses for the network (it resumes by itself), and words a failure from its code: a plain,
// translated sentence, never a URL or tool output.
import test from "node:test";
import assert from "node:assert/strict";
import LocalAiModelsPanel from "../src/client/components/panels/LocalAiModelsPanel.js";

function panel() {
  const p = new LocalAiModelsPanel();
  p.shell = { t: (key) => `⟦${key}⟧` };
  return p;
}

const base = { id: "qwen3-1.7b", kind: "llm", quant: "Q4_K_M", ramRequiredMB: 1300, runnable: true, qualityTier: "fast" };

test("a download waiting for the network says so, translated, and keeps the panel refreshing", () => {
  const html = panel()._renderRow({ ...base, state: "downloading", phase: "waiting-for-network" });
  assert.match(html, /⟦Waiting for the internet connection⟧/);
  assert.doesNotMatch(html, /Downloading/);
  assert.match(html, /lam-badge-downloading/); // the poll loop keeps running and sees the resume
});

test("a coded download failure shows its translated sentence, with Retry", () => {
  const html = panel()._renderRow({ ...base, state: "error", errorCode: "not-found", errorReason: "The file is no longer available from its download source." });
  assert.match(html, /⟦The file is no longer available from its download source\.⟧/);
  assert.match(html, /lam-download-btn/);
});

test("a plain downloading row is unchanged", () => {
  const html = panel()._renderRow({ ...base, state: "downloading", phase: "downloading" });
  assert.match(html, /⟦Downloading⟧/);
});

test("downloading and waiting rows offer a translated Cancel", () => {
  for (const phase of ["downloading", "waiting-for-network"]) {
    const html = panel()._renderRow({ ...base, state: "downloading", phase });
    assert.match(html, /class="btn btn-sm btn-outline-secondary lam-cancel-btn" data-id="qwen3-1.7b">⟦Cancel⟧</, phase);
  }
});
