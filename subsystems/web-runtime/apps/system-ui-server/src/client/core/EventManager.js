export class EventManager {
  constructor(socket) {
    this.log = (typeof window !== "undefined" && window.Logger) ? new window.Logger("EventManager") : console;
    this.socket = socket;
    this.localListeners = {};
  }

  server = {
    on: (eventName, callback) => {
      this.socket.on(eventName, callback);
    },
    off: (eventName, callback) => {
      this.socket.off(eventName, callback);
    },
  };

  local = {
    // Deduplicates by callback reference: a component whose setup code runs
    // more than once (a second mount, a hot-reload, a defensive re-init
    // guard that isn't perfectly exhaustive) would otherwise silently stack
    // up duplicate listeners, each firing on every future event -- easy to
    // introduce by accident and hard to notice until something like
    // SERVER_CONNECTED-driven reconnect handlers start double-firing.
    on: (eventName, callback) => {
      if (typeof callback !== 'function') {
        this.log.warn(`EventManager: Attempted to register non-function listener for event '${eventName}'`, callback);
        return;
      }
      if (!this.localListeners[eventName]) {
        this.localListeners[eventName] = [];
      }
      if (this.localListeners[eventName].includes(callback)) return;
      this.localListeners[eventName].push(callback);
    },
    off: (eventName, callback) => {
      if (this.localListeners[eventName]) {
        this.localListeners[eventName] = this.localListeners[eventName].filter(
          (cb) => cb !== callback
        );
      }
    },
    emit: (eventName, ...args) => {
      this.fireLocal(eventName, ...args);
    },
  };

  fireLocal = (eventName, ...args) => {
    if (this.localListeners[eventName]) {
      this.localListeners[eventName].forEach((callback) => {
        try {
          if (typeof callback === 'function') {
            callback(...args);
          }
        } catch (error) {
          this.log.error(`Error in local event listener for ${eventName}`, error);
        }
      });
    }
  };
}