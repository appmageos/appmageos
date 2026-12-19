import test from "node:test";
import assert from "node:assert/strict";
import { comparePhoneIdentities, extractAddressUser, normalizePhoneIdentity } from "../src/server/contacts/PhoneIdentity.js";

test("carrier and SIP representations normalize to one E.164 identity", () => {
  const variants = ["+91 98765 43210", "00919876543210", "tel:+919876543210", '"Caller" <sip:+919876543210@sip.telnyx.com;user=phone>'];
  for (const variant of variants) assert.equal(normalizePhoneIdentity(variant, "IN").canonical, "+919876543210");
  assert.equal(normalizePhoneIdentity("09876543210", "IN").canonical, "+919876543210");
});

test("SIP parsing strips transport and URI parameters without suffix matching", () => {
  assert.equal(extractAddressUser("sip:13025550143@sip.telnyx.com;transport=tls"), "13025550143");
  assert.equal(comparePhoneIdentities("+13025550143", "3025550143", "US").matched, true);
  assert.equal(comparePhoneIdentities("+13025550143", "5550143", "US").matched, false);
});

test("private carrier identities never match contacts", () => {
  const identity = normalizePhoneIdentity("sip:anonymous@anonymous.invalid", "US");
  assert.equal(identity.kind, "private");
  assert.deepEqual(identity.matchKeys, []);
});
