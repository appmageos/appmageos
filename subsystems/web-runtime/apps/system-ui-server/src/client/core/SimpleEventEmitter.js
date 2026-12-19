export class SimpleEventEmitter {
    constructor() {
        this.log = (typeof window !== "undefined" && window.Logger) ? new window.Logger("SimpleEventEmitter") : console;
        this._listeners = new Map();
    }

    on(eventName, listener) {
        if (!this._listeners.has(eventName)) {
            this._listeners.set(eventName, []);
        }
        this._listeners.get(eventName).push(listener);
    }

    off(eventName, listener) {
        if (!this._listeners.has(eventName)) {
            return;
        }
        const listeners = this._listeners.get(eventName);
        const index = listeners.indexOf(listener);
        if (index > -1) {
            listeners.splice(index, 1);
        }
    }

    emit(eventName, ...args) {
        if (!this._listeners.has(eventName)) {
            return;
        }
        // Create a copy of the listeners array in case a listener modifies the array during iteration
        const listeners = [...this._listeners.get(eventName)];
        listeners.forEach(listener => {
            try {
                listener(...args);
            } catch (e) {
                this.log.error(`Error in event listener for '${eventName}':`, e);
            }
        });
    }

    removeAllListeners(eventName) {
        if (eventName) {
            this._listeners.delete(eventName);
        } else {
            this._listeners.clear();
        }
    }
}
