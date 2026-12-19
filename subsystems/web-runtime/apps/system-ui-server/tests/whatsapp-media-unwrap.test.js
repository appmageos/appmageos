import { describe, it, expect } from "bun:test";
import { WhatsAppBridgeEngine } from "../../whatsapp-bridge/src/bridge-server.js";

describe("WhatsApp Message Normalization & Unwrapping", () => {
  const engine = new WhatsAppBridgeEngine({ accountId: "test_acc" });

  it("unwraps ephemeral messages recursively", () => {
    const raw = {
      ephemeralMessage: {
        message: {
          imageMessage: {
            caption: "Secret ephemeral picture",
            mimetype: "image/jpeg"
          }
        }
      }
    };
    const norm = engine.normalizeMessageContent(raw);
    expect(norm.imageMessage).toBeDefined();
    expect(norm.imageMessage.caption).toBe("Secret ephemeral picture");
  });

  it("unwraps view-once v1, v2 and v2Extension messages", () => {
    const v1 = { viewOnceMessage: { message: { videoMessage: { seconds: 12 } } } };
    expect(engine.normalizeMessageContent(v1).videoMessage.seconds).toBe(12);

    const v2 = { viewOnceMessageV2: { message: { audioMessage: { ptt: true } } } };
    expect(engine.normalizeMessageContent(v2).audioMessage.ptt).toBe(true);

    const v2ext = { viewOnceMessageV2Extension: { message: { imageMessage: { caption: "ext" } } } };
    expect(engine.normalizeMessageContent(v2ext).imageMessage.caption).toBe("ext");
  });

  it("unwraps documentWithCaptionMessage", () => {
    const doc = {
      documentWithCaptionMessage: {
        message: {
          documentMessage: {
            fileName: "contract.pdf",
            caption: "Please sign"
          }
        }
      }
    };
    const norm = engine.normalizeMessageContent(doc);
    expect(norm.documentMessage.fileName).toBe("contract.pdf");
    expect(norm.documentMessage.caption).toBe("Please sign");
  });

  it("unwraps interactive and template messages", () => {
    const interactive = {
      interactiveMessage: {
        header: {
          imageMessage: { caption: "Interactive Header" }
        },
        body: { text: "Click below" }
      }
    };
    const norm = engine.normalizeMessageContent(interactive);
    expect(norm.imageMessage.caption).toBe("Interactive Header");
    expect(norm.conversation).toBe("Click below");
  });
});
