import { describe, it, expect } from "bun:test";
import {
  extractWhatsAppJidInfo,
  resolveWhatsAppDisplayName,
  normalizePhoneIdentity
} from "../src/server/contacts/PhoneIdentity.js";

describe("WhatsApp PhoneIdentity & Name Resolution", () => {
  it("extracts phone, user, server, device and group info from various JID formats", () => {
    const direct = extractWhatsAppJidInfo("919876543210:4@s.whatsapp.net");
    expect(direct.user).toBe("919876543210");
    expect(direct.server).toBe("s.whatsapp.net");
    expect(direct.device).toBe(4);
    expect(direct.phoneNormalized).toBe("+919876543210");
    expect(direct.isGroup).toBe(false);
    expect(direct.isLid).toBe(false);

    const lid = extractWhatsAppJidInfo("12345678901234@lid");
    expect(direct.isGroup).toBe(false);
    expect(lid.isLid).toBe(true);

    const group = extractWhatsAppJidInfo("120363025555555@g.us");
    expect(group.isGroup).toBe(true);
    expect(group.user).toBe("120363025555555");
  });

  it("strictly follows deterministic display name precedence hierarchy", () => {
    // 1. Linked local contact name takes ultimate precedence
    const n1 = resolveWhatsAppDisplayName({
      localContactName: "John Doe (Work)",
      verifiedBizName: "Acme Corp",
      waContactName: "John",
      pushName: "Johnny",
      phone: "+14155552671"
    });
    expect(n1).toBe("John Doe (Work)");

    // 2. Verified Business Name takes second precedence
    const n2 = resolveWhatsAppDisplayName({
      verifiedBizName: "Acme Corp",
      waContactName: "John",
      pushName: "Johnny",
      phone: "+14155552671"
    });
    expect(n2).toBe("Acme Corp");

    // 3. WhatsApp contact book name takes third precedence
    const n3 = resolveWhatsAppDisplayName({
      waContactName: "John Smith",
      pushName: "Johnny",
      phone: "+14155552671"
    });
    expect(n3).toBe("John Smith");

    // 4. Push name takes fourth precedence
    const n4 = resolveWhatsAppDisplayName({
      pushName: "Johnny",
      phone: "+14155552671"
    });
    expect(n4).toBe("Johnny");

    // 5. Formatted E.164 phone number
    const n5 = resolveWhatsAppDisplayName({
      phone: "14155552671"
    });
    expect(n5).toBe("+14155552671");

    // 6. Honest fallback for unknown
    const n6 = resolveWhatsAppDisplayName({});
    expect(n6).toBe("WhatsApp Contact");
  });
});
