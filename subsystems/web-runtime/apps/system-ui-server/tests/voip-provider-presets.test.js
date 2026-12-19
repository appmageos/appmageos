import test from "node:test";
import assert from "node:assert/strict";
import SipVoipProvider from "../src/server/accounts/providers/SipVoipProvider.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";

test("SipVoipProvider exposes provider presets for major VoIP providers", () => {
  const provider = accountProviderRegistry.getProvider("sip-voip");
  assert.ok(provider, "sip-voip provider should be registered");

  const authSpec = provider.getAuthSpec();
  assert.equal(authSpec.type, "form_fields");
  assert.ok(Array.isArray(authSpec.presets), "presets should be an array");

  const presetIds = authSpec.presets.map(p => p.id);
  assert.ok(presetIds.includes("custom"), "should include custom PBX preset");
  assert.ok(presetIds.includes("twilio"), "should include Twilio preset");
  assert.ok(presetIds.includes("telnyx"), "should include Telnyx preset");
  assert.ok(presetIds.includes("flowroute"), "should include Flowroute preset");
  assert.ok(presetIds.includes("voipms"), "should include VoIP.ms preset");
  assert.ok(presetIds.includes("plivo"), "should include Plivo preset");

  const custom = authSpec.presets.find(p => p.id === "custom");
  assert.equal(custom.defaults.port, 5061, "generic TLS must use the standard secure SIP port");
  assert.equal(custom.defaults.transport, "TLS");

  // Verify Twilio preset details
  const twilio = authSpec.presets.find(p => p.id === "twilio");
  assert.equal(twilio.defaults.port, 5061);
  assert.equal(twilio.defaults.transport, "TLS");
  assert.equal(twilio.defaults.dtmfMode, "rtpevent");
  assert.ok(twilio.guide.includes("Twilio Console"));

  // Verify Telnyx preset details
  const telnyx = authSpec.presets.find(p => p.id === "telnyx");
  assert.equal(telnyx.defaults.server, "sip.telnyx.com");
  assert.equal(telnyx.defaults.natTraversal, "auto");
  assert.ok(telnyx.guide.includes("Telnyx"));

  const plivo = authSpec.presets.find(p => p.id === "plivo");
  assert.equal(plivo.defaults.port, 5060);
  assert.equal(plivo.defaults.transport, "UDP", "Plivo SIP endpoints use UDP on 5060 by default");
});

test("SipVoipProvider core fields only contain bare minimum mandatory fields", () => {
  const provider = new SipVoipProvider();
  const authSpec = provider.getAuthSpec();

  const coreFieldNames = authSpec.fields.map(f => f.name);
  assert.deepEqual(coreFieldNames, [
    "server", "username", "password", "port", "callerIdNumber", "callerIdDisplayName"
  ]);

  const requiredFields = authSpec.fields.filter(f => f.required).map(f => f.name);
  assert.deepEqual(requiredFields, ["server", "username", "password"]);
});

test("SipVoipProvider advanced fields are structured in logical groups", () => {
  const provider = new SipVoipProvider();
  const authSpec = provider.getAuthSpec();

  assert.ok(Array.isArray(authSpec.advancedGroups), "advancedGroups must be an array");
  const groupIds = authSpec.advancedGroups.map(g => g.id);

  assert.ok(groupIds.includes("transport_network"));
  assert.ok(groupIds.includes("auth_identity"));
  assert.ok(groupIds.includes("nat_media"));
  assert.ok(groupIds.includes("security_tls"));
  assert.ok(groupIds.includes("ai_agent"));
  assert.ok(groupIds.includes("voicemail_routing"));

  // Verify specific grouped fields
  const transportGroup = authSpec.advancedGroups.find(g => g.id === "transport_network");
  const transportFieldNames = transportGroup.fields.map(f => f.name);
  assert.ok(transportFieldNames.includes("transport"));
  assert.ok(transportFieldNames.includes("outboundProxy"));
  assert.ok(transportFieldNames.includes("dtmfMode"));

  const natGroup = authSpec.advancedGroups.find(g => g.id === "nat_media");
  const natFieldNames = natGroup.fields.map(f => f.name);
  assert.ok(natFieldNames.includes("natTraversal"));
  assert.ok(natFieldNames.includes("stunServer"));
  assert.ok(natFieldNames.includes("turnServer"));
});

test("SipVoipProvider credential validation logic", async () => {
  const provider = new SipVoipProvider();

  // Valid credentials
  await assert.doesNotReject(() => provider.validateCredentials({
    server: "sip.telnyx.com",
    username: "testuser",
    password: "secretpassword",
    callerIdNumber: "+12125551234"
  }));

  // Missing server
  await assert.rejects(
    () => provider.validateCredentials({ username: "testuser", password: "secretpassword" }),
    /Missing required SIP connection details/
  );

  // Missing username
  await assert.rejects(
    () => provider.validateCredentials({ server: "sip.telnyx.com", password: "secretpassword" }),
    /Missing required SIP connection details/
  );

  // Missing password
  await assert.rejects(
    () => provider.validateCredentials({ server: "sip.telnyx.com", username: "testuser" }),
    /Missing required SIP connection details/
  );

  // Invalid Caller ID format
  await assert.rejects(
    () => provider.validateCredentials({
      server: "sip.telnyx.com",
      username: "testuser",
      password: "secretpassword",
      callerIdNumber: "12345" // Not E.164
    }),
    /Outbound caller ID must use E\.164 format/
  );
});

test("SipVoipProvider verifies the same healed TLS endpoint used by baresip", async () => {
  const provider = new SipVoipProvider();
  const probes = [];
  provider._probeSocket = async (...args) => { probes.push(args); };
  const result = await provider.verifyConnection({}, {
    server: "pbx.example.test", username: "1000", password: "secret", transport: "TLS", port: 5060
  });
  assert.equal(result.healthy, true);
  assert.deepEqual(probes, [["pbx.example.test", 5061, true]]);
});
