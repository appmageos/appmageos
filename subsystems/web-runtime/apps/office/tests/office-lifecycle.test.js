import test from "node:test";
import assert from "node:assert/strict";
import { WriterEngineAdapter } from "../src/client/components/writer/WriterEngineAdapter.js";
import { SheetsEngineAdapter } from "../src/client/components/sheets/SheetsEngineAdapter.js";
import { SlidesEngineAdapter } from "../src/client/components/slides/SlidesEngineAdapter.js";
import { PdfEngineAdapter } from "../src/client/components/pdf/PdfEngineAdapter.js";

for (const Type of [WriterEngineAdapter, SheetsEngineAdapter, SlidesEngineAdapter, PdfEngineAdapter]) {
  test(`${Type.name} never mounts a late vendor after disposal`, async () => {
    const adapter = Object.create(Type.prototype);
    let finish, effects = 0;
    const vendor = new Promise(resolve => { finish = resolve; });
    Object.assign(adapter, { vendor: null, loadVendor: () => vendor,
      applyStyles() {}, el: () => ({ append() {} }), ribbonBar: { render() { return {}; } },
      loadStylesheet() { effects += 1; }, setupResizeObserver() { effects += 1; },
      thumbCancelToken: {}, cancelAllRenderTasks() {}, destroyUniver() {} });
    const mounting = adapter.mount({ replaceChildren() {} });
    adapter.destroy();
    finish({ ReactDOM: { createRoot() { effects += 1; return {}; } }, React: { createRef() { return {}; } }, pdfjsLib: { GlobalWorkerOptions: {} } });
    await mounting;
    assert.equal(effects, 0);
    assert.equal(adapter.vendor, null);
  });
}
