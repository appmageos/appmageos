import { BaseClass } from "../runtime-kit/index.js";
import { RawFrameDecoder, encodeFrame, MAX_FRAME_BYTES } from "./RawFrameCodec.js";

const MAX_PENDING_BYTES = 4 * 1024 * 1024;
// A user-session-server restart takes a few seconds before its
// transport socket is back. The old schedule doubled without a cap (500 ms up
// to 64 s), so a browser could sit out a long backoff after the runtime was
// already listening. Retry at most every 2 s, for about a minute and a half.
const MAX_RECONNECT_ATTEMPTS = 45;
const RECONNECT_BASE_MS = 250;
const RECONNECT_MAX_MS = 2_000;

async function connectUnix(path, handlers) {
  return Bun.connect({
    unix: path,
    socket: {
      data(_socket, chunk) { handlers.data(chunk); },
      drain() { handlers.drain(); },
      close() { handlers.close(); },
      error(_socket, error) { handlers.error(error); },
    },
  });
}

export class WebSocketRelay extends BaseClass {
  constructor({ connector = connectUnix } = {}, appServer = null) {
    super(appServer);
    this.connector = connector;
  }

  async open(ws) {
    const state = ws.data;
    state.ws = ws;
    state.queue = [];
    state.queueBytes = 0;
    state.ready = false;
    state.blocked = false;
    state.reconnectAttempts = 0;
    state.reconnectTimer = null;
    state.closed = false;
    // Tracks whether #connect has ever succeeded before, so a later
    // successful (re)connect can be told apart from the very first one --
    // see #connect's own comment for why this matters.
    state.everConnected = false;
    state.decoder = new RawFrameDecoder(message => {
      if (state.closed) return;
      const status = ws.send(message);
      if (status === -1) state.upstream?.pause?.();
    });
    await this.#connect(state);
  }

  async #connect(state) {
    if (state.closed) return;
    try {
      state.ready = false;
      this.log.info(`Connecting to session transport socket: ${state.identity.transportSocket} for uid=${state.identity.uid}`);
      // One token per connection attempt: Bun reports a failing socket as
      // both `error` and `close`, and a stale connection's late callbacks
      // must not tear down (or double-schedule) its replacement.
      const attempt = {};
      state.attempt = attempt;
      const current = () => state.attempt === attempt;
      state.upstream = await this.connector(state.identity.transportSocket, {
        data: chunk => {
          if (state.closed || !current()) return;
          try { state.decoder.push(chunk); } catch { state.ws.close(1009, "Invalid upstream frame"); }
        },
        drain: () => { if (current()) this.#flush(state); },
        close: () => { if (current()) this.#onUpstreamClose(state); },
        error: () => { if (current()) this.#onUpstreamClose(state); },
      });
      if (!current() || state.closed) {
        // Closed while connecting (or the browser left): a retry is already scheduled.
        state.upstream?.end?.();
        if (!current()) state.upstream = null;
        return;
      }
      // Successfully connected — reset reconnect counter
      state.reconnectAttempts = 0;
      const preface = encodeFrame({
        v: 1,
        type: "gateway:open",
        identity: {
          uid: state.identity.uid,
          user: state.identity.user,
          userId: state.identity.userId,
          appId: state.identity.appId,
          // Set only for an app-scoped identity (an installed app); absent means system.
          ...(state.identity.trust ? { trust: state.identity.trust } : {}),
        },
      });
      this.log.info(`Connected. Queue length before prepending preface: ${state.queue.length}`);
      this.#enqueue(state, preface, true);
      this.log.info(`Queue length after prepending preface: ${state.queue.length}`);
      state.ready = true; // Set ready AFTER enqueuing preface!
      // Flush any messages that arrived while we were reconnecting
      if (!state.blocked) this.#flush(state);

      if (state.everConnected) {
        this.log.info("Upstream reconnected after a prior loss -- notifying browser.");
        state.ws.send(JSON.stringify({ v: 1, type: "gateway:upstream-reconnected" }));
      }
      state.everConnected = true;
    } catch (err) {
      // A missing or refusing socket is the runtime restarting, an expected state.
      if (err?.code === "ENOENT" || err?.code === "EACCES" || err?.code === "ECONNREFUSED") this.log.info(`Session runtime not listening yet (${err.code})`);
      else this.log.error("Connection failed:", err);
      this.#onUpstreamClose(state);
    }
  }

  #onUpstreamClose(state) {
    if (state.closed || state.reconnectTimer) return;
    state.attempt = null;
    // Tell the browser once per loss, so it can fail RPCs the old runtime
    // will never answer. Frames it sends from now on are queued
    // here and reach the replacement runtime after the reconnect.
    if (state.upstream && state.everConnected) {
      try { state.ws.send(JSON.stringify({ v: 1, type: "gateway:upstream-lost" })); } catch { /* browser already gone */ }
    }
    state.ready = false;
    state.upstream = null;

    if (state.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      // Give up — close the browser WS
      state.closed = true;
      state.ws.close(1011, "Session runtime unavailable");
      return;
    }

    // Exponential backoff capped at RECONNECT_MAX_MS: 250ms, 500ms, 1s, 2s, 2s, ...
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, state.reconnectAttempts));
    state.reconnectAttempts++;
    this.log.info(`Transport closed — reconnecting in ${delay}ms (attempt ${state.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      this.#connect(state);
    }, delay);
  }

  message(ws, message) {
    if (typeof message !== "string") {
      ws.close(1003, "Binary protocol envelopes are not supported");
      return;
    }
    if (Buffer.byteLength(message) > MAX_FRAME_BYTES) {
      ws.close(1009, "Message too large");
      return;
    }
    try {
      const envelope = JSON.parse(message);
      if (envelope?.type === "gateway:open" || envelope?.identity) {
        ws.close(1008, "Client identity is server controlled");
        return;
      }
    } catch {
      ws.close(1007, "Invalid protocol envelope");
      return;
    }
    // Buffer messages while reconnecting — they will be flushed once reconnected
    this.#write(ws.data, encodeFrame(message));
  }

  drain(ws) {
    ws.data.upstream?.resume?.();
  }

  close(ws) {
    const state = ws.data;
    state.closed = true;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    state.upstream?.end?.();
  }

  #write(state, frame) {
    if (!state.ready || state.blocked || state.queue.length) {
      this.#enqueue(state, frame);
    } else {
      const written = state.upstream.write(frame);
      if (written !== true && written < frame.length) {
        this.log.info(`Write blocked/partial: ${written}. Enqueuing remainder.`);
        this.#enqueue(state, frame.subarray(Math.max(0, Number(written) || 0)));
        state.blocked = true;
      }
    }
    if (state.queueBytes > MAX_PENDING_BYTES) {
      state.ws?.close?.(1013, "Session runtime is overloaded");
      state.upstream?.end?.();
    }
  }

  #flush(state) {
    state.blocked = false;
    while (state.queue.length) {
      const frame = state.queue.shift();
      state.queueBytes -= frame.length;
      const written = state.upstream.write(frame);
      if (written !== true && written < frame.length) {
        this.log.info("Flush blocked/partial. Re-enqueuing frame.");
        this.#enqueue(state, frame.subarray(Math.max(0, Number(written) || 0)), true);
        state.blocked = true;
        return;
      }
    }
  }

  #enqueue(state, frame, front = false) {
    if (!frame.length) return;
    if (front) state.queue.unshift(frame);
    else state.queue.push(frame);
    state.queueBytes += frame.length;
  }
}
