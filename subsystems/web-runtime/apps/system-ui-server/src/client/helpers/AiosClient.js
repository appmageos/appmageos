/**
 * AiosClient — Socket.io client gateway for the AppMageOS web runtime.
 * Dispatches 'aios:offline' / 'aios:online' custom events so any view can
 * react without coupling to this module directly.
 */

import { Logger } from "../core/Logger.js";

const log = new Logger("AiosClient");

class AiosClient {
  constructor() {
    this.socket = null;
    this.token  = null;
    this._online = false;
  }

  async init(token) {
    this.token = token;

    if (typeof io === 'undefined') {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = '/socket.io/socket.io.js';
        s.onload = resolve;
        s.onerror = reject;
        document.head.appendChild(s);
      });
    }

    this.socket = io('http://localhost:7070', {
      auth: { token },
      reconnection: true,
      reconnectionDelay: 3000,
      reconnectionAttempts: Infinity,
    });

    this.socket.on('connect', () => {
      log.info('Connected to AI-OS Socket.io gateway');
      this._online = true;
      window.dispatchEvent(new CustomEvent('aios:online'));
    });

    this.socket.on('disconnect', (reason) => {
      log.warn('Socket disconnected:', reason);
      this._online = false;
      window.dispatchEvent(new CustomEvent('aios:offline', { detail: { reason } }));
    });

    this.socket.on('connect_error', (e) => {
      log.error('Socket connect error:', e.message);
      this._online = false;
      window.dispatchEvent(new CustomEvent('aios:offline', { detail: { reason: e.message } }));
    });

    return new Promise((resolve, reject) => {
      const onConnect = () => { cleanup(); resolve(this); };
      const onError   = (e) => { cleanup(); reject(e); };
      const cleanup   = () => {
        this.socket.off('connect',       onConnect);
        this.socket.off('connect_error', onError);
      };
      this.socket.once('connect',       onConnect);
      this.socket.once('connect_error', onError);
    });
  }

  get isOnline() {
    return this._online;
  }

  async callRpc(component, method, ...args) {
    if (!this.socket) throw new Error('Socket not initialized.');
    return new Promise((resolve, reject) => {
      this.socket.emit('rpc', { component, method, args }, (response) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response.result);
      });
    });
  }
}

window.AiosClient = new AiosClient();
export default window.AiosClient;
