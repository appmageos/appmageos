import { access, chmod, unlink } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { DEFAULT_LIMITS, PROTOCOL_VERSION, protocolError } from "../shared/protocol.js";
import { dirname } from "node:path";
import { grantGatewayAccess } from "./AccessControl.js";
import { callerFacts } from "./peer.js";

export const GATEWAY_OPEN_TYPE = "gateway:open";

export function encodeFrame(value, limits = DEFAULT_LIMITS) {
  const payload = Buffer.from(JSON.stringify(value));
  if (payload.length > limits.maxMessageBytes) throw protocolError("PAYLOAD_TOO_LARGE", "Relay frame exceeds the payload limit");
  const frame = Buffer.allocUnsafe(payload.length + 4);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export function decodeFrames(buffer, chunk, limits = DEFAULT_LIMITS) {
  let pending = buffer?.length ? Buffer.concat([buffer, Buffer.from(chunk)]) : Buffer.from(chunk);
  const frames = [];
  while (pending.length >= 4) {
    const length = pending.readUInt32BE(0);
    if (length > limits.maxMessageBytes) throw protocolError("PAYLOAD_TOO_LARGE", "Relay frame exceeds the payload limit");
    if (pending.length < length + 4) break;
    frames.push(pending.subarray(4, length + 4).toString("utf8"));
    pending = pending.subarray(length + 4);
  }
  return { frames, remainder: pending };
}

export class RawTransportServer {
  constructor({ socketPath, sessionServer, authenticateIdentity, limits = DEFAULT_LIMITS, logger = console, gatewayUser = process.env.APPMAGE_GATEWAY_USER, developmentMarker = "/usr/lib/appmage/development-mode" }) {
    this.socketPath = socketPath;
    this.sessionServer = sessionServer;
    this.authenticateIdentity = authenticateIdentity;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.logger = logger;
    this.gatewayUser = gatewayUser;
    this.developmentMarker = developmentMarker;
    this.developmentImage = false;
    this.listener = null;
  }

  async listen() {
    // Unlink stale socket file before binding to avoid EADDRINUSE on restart.
    await unlink(this.socketPath).catch(() => {});
    this.developmentImage = await access(this.developmentMarker).then(() => true, () => false);
    this.listener = Bun.listen({
      unix: this.socketPath,
      socket: {
        open: socket => {
          socket.data = { buffer: Buffer.alloc(0), state: null, processing: Promise.resolve(), outbound: [], outboundBytes: 0 };
          socket.timeout?.(5);
        },
        data: (socket, chunk) => this.#data(socket, chunk),
        drain: socket => this.#drain(socket),
        close: socket => this.#close(socket),
        timeout: socket => socket.end(),
        error: (_socket, error) => this.logger.error?.("Raw session relay error", error),
      },
    });
    await chmod(this.socketPath, 0o600);
    await grantGatewayAccess({ directory: dirname(this.socketPath), sockets: [this.socketPath], gatewayUser: this.gatewayUser });
    return this;
  }

  #data(socket, chunk) {
    try {
      const decoded = decodeFrames(socket.data.buffer, chunk, this.limits);
      socket.data.buffer = decoded.remainder;
      for (const raw of decoded.frames) {
        socket.data.processing = socket.data.processing.then(() => this.#frame(socket, raw)).catch(error => {
          this.logger.warn?.("Closing invalid raw relay", error?.message);
          socket.end();
        });
      }
    } catch (error) {
      this.logger.warn?.("Closing oversized raw relay", error?.message);
      socket.end();
    }
  }

  async #frame(socket, raw) {
    if (!socket.data.state) {
      let open;
      try { open = JSON.parse(raw); } catch { throw protocolError("INVALID_GATEWAY_OPEN", "Gateway identity frame is invalid"); }
      if (open?.v !== PROTOCOL_VERSION || open?.type !== GATEWAY_OPEN_TYPE) {
        throw protocolError("INVALID_GATEWAY_OPEN", `Gateway identity frame is required, received: ${JSON.stringify(open)}`);
      }
      const claimed = await this.authenticateIdentity(open.identity);
      const identity = { ...claimed, ...(await callerFacts(claimed, socket.fd, { gatewayUser: this.gatewayUser, developmentImage: this.developmentImage, log: this.logger })) };
      const ws = {
        get bufferedAmount() { return socket.getBufferSize?.() || 0; },
        send: payload => this.#send(socket, encodeFrame(JSON.parse(payload), this.limits)),
        close: () => socket.end(),
      };
      socket.data.state = await this.sessionServer.openConnection(ws, identity);
      socket.timeout?.(0);
      return;
    }
    await this.sessionServer.handleMessage(socket.data.state, raw);
  }

  async #close(socket) {
    if (socket.data?.state) await this.sessionServer.closeConnection(socket.data.state);
  }

  #send(socket, frame) {
    if (socket.data.outbound.length) {
      this.#enqueue(socket, frame);
      return 0;
    }
    const written = socket.write(frame);
    const count = written === true ? frame.length : Math.max(0, Number(written) || 0);
    if (count < frame.length) this.#enqueue(socket, frame.subarray(count));
    return count;
  }

  #drain(socket) {
    while (socket.data.outbound.length) {
      const frame = socket.data.outbound.shift();
      socket.data.outboundBytes -= frame.length;
      const written = socket.write(frame);
      const count = written === true ? frame.length : Math.max(0, Number(written) || 0);
      if (count < frame.length) {
        this.#enqueue(socket, frame.subarray(count), true);
        return;
      }
    }
  }

  #enqueue(socket, frame, front = false) {
    if (!frame.length) return;
    if (front) socket.data.outbound.unshift(frame);
    else socket.data.outbound.push(frame);
    socket.data.outboundBytes += frame.length;
    if (socket.data.outboundBytes > this.limits.maxBufferedBytes) socket.end();
  }

  stop() { this.listener?.stop?.(true); this.listener = null; }
}
