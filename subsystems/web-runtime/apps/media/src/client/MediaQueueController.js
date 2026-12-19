import { Logger } from "@appmage/app-sdk";
export class MediaQueueController {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor() {
    this.items = [];
    this.currentIndex = -1;
    this.shuffleIndices = [];
    this.shufflePointer = 0;
    this.listeners = new Set();
    this.revision = 0;
  }

  setQueue(items = [], startIndex = 0) {
    this.items = Array.isArray(items) ? [...items] : [items];
    this.currentIndex = this.items.length ? Math.max(0, Math.min(startIndex, this.items.length - 1)) : -1;
    this._rebuildShuffle();
    this.notify();
    return this.getCurrent();
  }

  enqueueNext(itemOrItems) {
    const toAdd = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
    if (this.currentIndex === -1 || this.items.length === 0) {
      return this.setQueue(toAdd, 0);
    }
    this.items.splice(this.currentIndex + 1, 0, ...toAdd);
    this._rebuildShuffle();
    this.notify();
  }

  enqueueLast(itemOrItems) {
    const toAdd = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
    if (this.items.length === 0) {
      return this.setQueue(toAdd, 0);
    }
    this.items.push(...toAdd);
    this._rebuildShuffle();
    this.notify();
  }

  removeAt(index) {
    if (index < 0 || index >= this.items.length) return;
    this.items.splice(index, 1);
    if (index < this.currentIndex) {
      this.currentIndex--;
    } else if (this.currentIndex >= this.items.length) {
      this.currentIndex = this.items.length - 1;
    }
    this._rebuildShuffle();
    this.notify();
  }

  move(fromIndex, toIndex) {
    if (fromIndex < 0 || fromIndex >= this.items.length || toIndex < 0 || toIndex >= this.items.length) return;
    const [moved] = this.items.splice(fromIndex, 1);
    this.items.splice(toIndex, 0, moved);

    if (this.currentIndex === fromIndex) {
      this.currentIndex = toIndex;
    } else if (fromIndex < this.currentIndex && toIndex >= this.currentIndex) {
      this.currentIndex--;
    } else if (fromIndex > this.currentIndex && toIndex <= this.currentIndex) {
      this.currentIndex++;
    }

    this._rebuildShuffle();
    this.notify();
  }

  clear() {
    this.items = [];
    this.currentIndex = -1;
    this.shuffleIndices = [];
    this.shufflePointer = 0;
    this.notify();
  }

  getCurrent() {
    if (this.currentIndex >= 0 && this.currentIndex < this.items.length) {
      return this.items[this.currentIndex];
    }
    return null;
  }

  hasNext(repeatMode = "off", isShuffle = false) {
    if (this.items.length === 0) return false;
    if (repeatMode === "all" || repeatMode === "one") return true;
    if (isShuffle) {
      return this.shufflePointer < this.shuffleIndices.length - 1;
    }
    return this.currentIndex < this.items.length - 1;
  }

  hasPrevious(isShuffle = false) {
    if (this.items.length === 0) return false;
    if (isShuffle) {
      return this.shufflePointer > 0;
    }
    return this.currentIndex > 0;
  }

  advance(repeatMode = "off", isShuffle = false) {
    if (this.items.length === 0) return null;

    if (repeatMode === "one") {
      return this.getCurrent();
    }

    if (isShuffle) {
      if (this.shufflePointer < this.shuffleIndices.length - 1) {
        this.shufflePointer++;
        this.currentIndex = this.shuffleIndices[this.shufflePointer];
      } else if (repeatMode === "all") {
        this._rebuildShuffle();
        this.shufflePointer = 0;
        this.currentIndex = this.shuffleIndices[0];
      } else {
        return null;
      }
    } else {
      if (this.currentIndex < this.items.length - 1) {
        this.currentIndex++;
      } else if (repeatMode === "all") {
        this.currentIndex = 0;
      } else {
        return null;
      }
    }

    this.notify();
    return this.getCurrent();
  }

  rewind(repeatMode = "off", isShuffle = false) {
    if (this.items.length === 0) return null;

    if (isShuffle) {
      if (this.shufflePointer > 0) {
        this.shufflePointer--;
        this.currentIndex = this.shuffleIndices[this.shufflePointer];
      } else if (repeatMode === "all") {
        this.shufflePointer = this.shuffleIndices.length - 1;
        this.currentIndex = this.shuffleIndices[this.shufflePointer];
      }
    } else {
      if (this.currentIndex > 0) {
        this.currentIndex--;
      } else if (repeatMode === "all") {
        this.currentIndex = this.items.length - 1;
      }
    }

    this.notify();
    return this.getCurrent();
  }

  _rebuildShuffle() {
    this.shuffleIndices = this.items.map((_, i) => i);
    // Fisher-Yates shuffle
    for (let i = this.shuffleIndices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.shuffleIndices[i], this.shuffleIndices[j]] = [this.shuffleIndices[j], this.shuffleIndices[i]];
    }
    // Put current index first if valid
    if (this.currentIndex >= 0) {
      const idxInShuffle = this.shuffleIndices.indexOf(this.currentIndex);
      if (idxInShuffle !== -1) {
        this.shuffleIndices.splice(idxInShuffle, 1);
        this.shuffleIndices.unshift(this.currentIndex);
      }
    }
    this.shufflePointer = 0;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify() {
    this.revision++;
    for (const fn of this.listeners) {
      try {
        fn(this);
      } catch (err) {
        this.log.error("Listener error:", err);
      }
    }
  }
}
