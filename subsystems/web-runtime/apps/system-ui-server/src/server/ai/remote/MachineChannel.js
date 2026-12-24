// The machine's end of one device channel: the handshake, then sealed records.
// See agent-connection-protocol.md "Device Channel".
//
// Records first travel over the relay (the agent manager). Once the device's WebRTC data channel
// is open, each side sends {t:"switch"} as its last record on the relay and every later record goes
// peer to peer. The device switches first (its channel is open both ways once it says so); this end
// switches when it has the device's switch and its own end of the data channel is open. Counters run across both paths, so a record that arrives on the data channel before
// the other side's switch waits in a small queue. Without WebRTC nothing switches and the relay
// carries everything (last resort).
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import {
  PROTOCOL_VERSION, RecordCipher, channelError, deriveKeys, deviceProofMessage as transcriptProofMessage, fromB64u,
  machineSigMessage, newEphemeral, publicKeyOf, sharedSecret, transcriptHash, verifyWith,
} from "./DeviceChannelCrypto.js";
import { ASSISTANT_CAPABILITY } from "./DeviceChannelTrust.js";

export const APP_ID = "org.appmage.MageLink";
const MAX_EARLY_RECORDS = 64;

export class MachineChannel extends BaseClass {
  /**
   * @param {{ channelId, machineId, localUser, machineKey, gate, send: (text:string)=>void,
   *           onReady?, onMessage?, onClose?, capability? }} options
   *   gate: see DeviceChannelTrust.js (challenge, admit, attach)
   */
  constructor(options, appServer = null) {
    super(appServer);
    Object.assign(this, { capability: ASSISTANT_CAPABILITY, onReady() {}, onMessage() {}, onClose() {} }, options);
    this.state = "new"; // new -> awaiting-auth -> ready -> closed
    this.device = null;
    this.path = { in: "relay", out: "relay" };
    this.rtcSend = null;      // set by the bridge when its data channel opens
    this.earlyRtc = [];       // data-channel records that came before the device's switch
  }

  async open(hello) {
    if (this.state !== "new") throw channelError("BAD_STATE", "Channel already opened.");
    try {
      if (hello?.t !== "hello" || hello.v !== PROTOCOL_VERSION) throw channelError("BAD_HANDSHAKE", "Expected hello v1.");
      const deviceId = String(hello.deviceId || "");
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(deviceId)) throw channelError("BAD_HANDSHAKE", "No valid device id.");
      publicKeyOf(hello.deviceKey, "deviceKey");
      publicKeyOf(hello.presenceKey, "presenceKey");
      fromB64u(hello.eph, { bytes: 32, name: "eph" });
      fromB64u(hello.nonce, { bytes: 16, name: "nonce" });
      if (!hello.ticket || typeof hello.ticket !== "object") throw channelError("TICKET_INVALID", "No session ticket.");
      // The machine's challenge for the device's proof is also this end's nonce.
      const { challengeId, challenge } = await this.gate.challenge();
      const eph = newEphemeral();
      const machineKey = await this.machineKey.publicKey();
      const th = transcriptHash({
        channelId: this.channelId, machineId: this.machineId, localUser: this.localUser, deviceId,
        deviceKey: hello.deviceKey.spki, presenceKey: hello.presenceKey.spki, deviceEph: hello.eph, deviceNonce: hello.nonce,
        machineKey: machineKey.spki, machineEph: eph.publicRaw, machineNonce: challenge,
      });
      const keys = deriveKeys(sharedSecret(eph.privateKey, hello.eph), th);
      Object.assign(this, { th, hello, challengeId, inbound: new RecordCipher(keys.d2m, this.channelId), outbound: new RecordCipher(keys.m2d, this.channelId) });
      this.device = { deviceId, deviceKey: hello.deviceKey, presenceKey: null };
      this.state = "awaiting-auth";
      this.send(JSON.stringify({ t: "accept", v: PROTOCOL_VERSION, machineKey, eph: eph.publicRaw, nonce: challenge, sig: await this.machineKey.sign(machineSigMessage(th)) }));
    } catch (error) {
      this.close("bad-handshake", error.message);
      throw error;
    }
  }

  /** A record from the relay. */
  async receive(text) {
    if (this.state === "closed") return;
    if (this.path.in === "rtc") return this.close("bad-record", "Records come by the data channel now.");
    return this._record(text);
  }

  /** A record from the WebRTC data channel. */
  async receiveRtc(text) {
    if (this.state !== "ready") return;
    if (this.path.in !== "rtc") {
      if (this.earlyRtc.length >= MAX_EARLY_RECORDS) return this.close("bad-record", "Too many records before the switch.");
      this.earlyRtc.push(text);
      return;
    }
    return this._record(text);
  }

  async _record(text) {
    let record;
    try { record = JSON.parse(text); } catch { return this.close("bad-record", "Not JSON."); }
    let message;
    try {
      if (this.state === "new") throw channelError("BAD_STATE", "No hello yet.");
      message = this.inbound.open(record);
    } catch (error) {
      return this.close("bad-record", error.message);
    }
    if (this.state === "awaiting-auth") return this._auth(message);
    if (message?.t === "switch") {
      // Open the waiting records now, in order, before any later one can arrive.
      const early = [];
      try { for (const t of this.earlyRtc.splice(0)) early.push(this.inbound.open(JSON.parse(t))); }
      catch (error) { return this.close("bad-record", error.message); }
      this.path.in = "rtc";
      try { this.onDeviceSwitch?.(); } catch {}
      for (const m of early) await this._dispatch(m);
      return;
    }
    return this._dispatch(message);
  }

  async _dispatch(message) {
    if (message?.t === "switch") return this.close("bad-record", "A second switch.");
    try { await this.onMessage(message); } catch (error) { this.log.warn("MachineChannel: message handler failed", { channelId: this.channelId, error: error?.message }); }
  }

  async _auth(message) {
    try {
      if (message?.t !== "auth") throw channelError("BAD_HANDSHAKE", "Expected auth.");
      // The device key signs this channel's transcript (binds the keys) ...
      const bound = transcriptProofMessage({ channelId: this.channelId, machineId: this.machineId, th: this.th });
      if (!verifyWith(this.device.deviceKey, bound, message.sig)) throw channelError("DEVICE_PROOF_INVALID", "The device signature does not verify.");
      // ... and the portal ticket plus our challenge say who it is and that it may.
      const who = await this.gate.admit({ hello: this.hello, challengeId: this.challengeId, proof: message.proof, capability: this.capability, machineId: this.machineId, localUser: this.localUser,
        onWaiting: ({ timeoutMs }) => { if (this.state === "awaiting-auth") this._sealAndSend({ t: "waiting", for: "person", timeoutMs }); } });
      if (this.state !== "awaiting-auth") return; // the device left while the person was being asked
      this.device = { ...this.device, deviceId: who.deviceId, name: who.name || null, presenceKey: who.presenceKey };
      this.detach = await this.gate.attach(who.deviceId, { kind: "assistant", close: (reason) => (reason === "assistant-off"
        ? this.close("revoked", "The Assistant is off for this device on this computer.", "DEVICE_ASSISTANT_OFF")
        : this.close("revoked", `This device was removed (${reason}).`)) });
      if (this.state !== "awaiting-auth") return this.detach?.();
      // Off or Forget may have come just before there was something to end. (The development gate has no settings.)
      if (this.gate.allows && !(await this.gate.allows(who.deviceId, "assistant"))) throw channelError("DEVICE_ASSISTANT_OFF", "The Assistant is off for this device on this computer.");
      if (this.state !== "awaiting-auth") return this.detach?.();
      this.state = "ready";
      const info = { t: "ready", user: this.localUser, machineId: this.machineId, appId: APP_ID, deviceId: who.deviceId, ticketVerified: who.ticketVerified === true, approvals: Boolean(who.presenceKey) };
      this.sendMessage(info);
      await this.onReady(info);
    } catch (error) {
      this.log.warn("MachineChannel: device refused", { channelId: this.channelId, code: error?.code, error: error?.message });
      const code = /^(DEVICE|TICKET|PORTAL)_/.test(String(error?.code || "")) ? error.code : null;
      this.close(code === "DEVICE_QUESTION_NOT_SHOWN" ? "not-asked" : code ? "refused" : "bad-handshake", error.message, code);
    }
  }

  sendMessage(message) {
    if (this.state !== "ready") return false;
    this._sealAndSend(message);
    return true;
  }

  _sealAndSend(message) {
    const text = JSON.stringify(this.outbound.seal(message));
    if (this.path.out === "rtc" && this.rtcSend) this.rtcSend(text);
    else this.send(text);
  }

  /** The bridge's data channel is open: the last relay record says so, the rest go peer to peer. */
  switchToRtc(rtcSend) {
    if (this.state !== "ready" || this.path.out === "rtc") return;
    this.rtcSend = rtcSend;
    this.sendMessage({ t: "switch" });
    this.path.out = "rtc";
  }

  /** `code` names the refusal (DEVICE_*, TICKET_*, PORTAL_*) so the device can say it in its own words. */
  close(reason = "closed", message = null, code = null) {
    if (this.state === "closed") return;
    this.state = "closed";
    try { this.detach?.(); } catch {}
    try { this.onClose(reason, message, code); } catch {}
  }
}
