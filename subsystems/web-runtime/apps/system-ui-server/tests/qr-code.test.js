// The QR code for "Sign in on another device". The expected matrices were produced by
// node-qrcode 1.5 (byte mode, level M) on the dev VM; ours must match module for module.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { qrMatrix, qrSvg } from "../src/server/helpers/qr-code.js";

const REFERENCE = {"a":{"size":21,"sha256":"94b44f88f972ee032cabad42c8a4b79723ac309b7c019d09aefd5dcd359b7515"},"http://os-dev.appmage.online:4035/device?code=BCDF-GHJK":{"size":33,"sha256":"0566e314a147f6b07c7e0c35ce01cc608f669dbf09b07598f3946f6afdff23b1"},"yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy":{"size":41,"sha256":"ae8a5dab44f560330e6e8a573f5f976b469e5fa0ee1e2917301e99a90180043b"},"ünïcødé ✓ 0123456789":{"size":25,"sha256":"cfa666edff78535d6b5f5c82588138dfa1cf8c73af00f3e7458ae4a96fb77e6b"},"https://example.com/pppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppp":{"size":57,"sha256":"b360249eec1d66f22c9c96a021f6a95efc77d421e2fbc05d91a674c2096d4cdc"}};

test("the matrix matches node-qrcode for versions 1 to 10, every mask it picked", () => {
  for (const [text, ref] of Object.entries(REFERENCE)) {
    const m = qrMatrix(text);
    assert.equal(m.length, ref.size, text.slice(0, 30));
    const rows = m.map((row) => row.map((v) => (v ? "1" : "0")).join("") + "\n").join("");
    assert.equal(createHash("sha256").update(rows).digest("hex"), ref.sha256, text.slice(0, 30));
  }
});

test("the SVG has a quiet zone, a label and nothing from the text but modules", () => {
  const svg = qrSvg('http://x/device?code=<b>"', { label: 'Scan <me>' });
  const n = qrMatrix(`http://x/device?code=<b>"`).length + 8; // 4-module quiet zone each side
  assert.ok(svg.startsWith(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}"`));
  assert.match(svg, /aria-label="Scan me"/);
  assert.ok(!svg.includes("<b>") && !svg.includes("device"));
  assert.throws(() => qrMatrix("x".repeat(300)), /too long/);
});
