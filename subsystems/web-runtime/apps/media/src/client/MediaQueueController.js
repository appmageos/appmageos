import { Logger } from "@appmage/app-sdk";
export class MediaQueueController {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor() {
    this.items = [];
    this.currentIndex = -1;
    this.shuffleIndices = [];
    /** The place in shuffleIndices of the last one that had its turn; -1 while none had. */
    this.shufflePointer = -1;
    this.listeners = new Set();
    this.revision = 0;
    /** The item at currentIndex has not had its turn yet: something outside the queue plays, and this comes after it. */
    this.waiting = false;
    /** Set by the player: whether something plays now that the queue does not hold. */
    this.playsOutside = () => false;
  }

  /** The place of the item that has its turn, or -1. */
  get playingIndex() { return this.waiting ? -1 : this.currentIndex; }

  /** Gives the item at `index` its turn. */
  select(index) {
    this.currentIndex = index;
    this.waiting = false;
    // In shuffle it comes in here, and what has not been played keeps its turn.
    const place = this.shuffleIndices.indexOf(index);
    if (place >= 0) {
      this.shuffleIndices.splice(place, 1);
      if (place > this.shufflePointer) this.shufflePointer += 1;
      this.shuffleIndices.splice(this.shufflePointer, 0, index);
    }
    this.notify();
    return this.getCurrent();
  }

  /** The first items of an empty queue. What plays meanwhile goes on, and they come after it. */
  _begin(items) {
    const outside = items.length > 0 && Boolean(this.playsOutside());
    this.setQueue(items, 0);
    if (!outside) return this.getCurrent();
    this.waitForTurn();
    this.notify();
    return null;
  }

  /** Something outside plays: no item has had its turn, and the one at currentIndex is the next. */
  waitForTurn() {
    this.waiting = true;
    this.shufflePointer = -1;
  }

  /**
   * Changes the list by `edit`, which gets its entries. In shuffle what had its turn keeps it, and what is new comes
   * at any later place, or as the next one.
   */
  _change(edit, { next = false } = {}) {
    const entries = this.items.map((item, was) => ({ item, was }));
    edit(entries);
    this.items = entries.map(({ item }) => item);
    const places = new Map(), added = [];
    entries.forEach(({ was }, index) => (was === undefined ? added.push(index) : places.set(was, index)));
    const kept = (list) => list.filter((was) => places.has(was)).map((was) => places.get(was));
    const had = kept(this.shuffleIndices.slice(0, this.shufflePointer + 1)), later = kept(this.shuffleIndices.slice(this.shufflePointer + 1));
    if (next) later.unshift(...added);
    else for (const index of added) later.splice(Math.floor(Math.random() * (later.length + 1)), 0, index);
    this.shuffleIndices = [...had, ...later];
    this.shufflePointer = had.length - 1;
  }

  setQueue(items = [], startIndex = 0) {
    this.items = Array.isArray(items) ? [...items] : [items];
    this.currentIndex = this.items.length ? Math.max(0, Math.min(startIndex, this.items.length - 1)) : -1;
    this.waiting = false;
    this._rebuildShuffle();
    this.notify();
    return this.getCurrent();
  }

  enqueueNext(itemOrItems) {
    const toAdd = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
    if (this.currentIndex === -1 || this.items.length === 0) {
      return this._begin(toAdd);
    }
    this._change((entries) => entries.splice(this.waiting ? this.currentIndex : this.currentIndex + 1, 0, ...toAdd.map((item) => ({ item }))), { next: true });
    this.notify();
  }

  enqueueLast(itemOrItems) {
    const toAdd = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
    if (this.items.length === 0) {
      return this._begin(toAdd);
    }
    this._change((entries) => entries.push(...toAdd.map((item) => ({ item }))));
    this.notify();
  }

  removeAt(index) {
    if (index < 0 || index >= this.items.length) return;
    this._change((entries) => entries.splice(index, 1));
    if (index < this.currentIndex) {
      this.currentIndex--;
    } else if (this.currentIndex >= this.items.length) {
      this.currentIndex = this.items.length - 1;
      this.waiting = false;
    } else if (index === this.currentIndex) {
      this.waiting = true; // the next one moved up to this place and has not been played
    }
    this.notify();
  }

  move(fromIndex, toIndex) {
    if (fromIndex < 0 || fromIndex >= this.items.length || toIndex < 0 || toIndex >= this.items.length) return;
    this._change((entries) => entries.splice(toIndex, 0, ...entries.splice(fromIndex, 1)));

    if (this.waiting) {
      // The place marks a gap, no title: what lies before it is over, what lies behind it has its turn.
      if (fromIndex < this.currentIndex) this.currentIndex--;
      if (toIndex < this.currentIndex) this.currentIndex++;
      if (this.currentIndex >= this.items.length) { this.currentIndex = this.items.length - 1; this.waiting = false; }
    } else if (this.currentIndex === fromIndex) {
      this.currentIndex = toIndex;
    } else if (fromIndex < this.currentIndex && toIndex >= this.currentIndex) {
      this.currentIndex--;
    } else if (fromIndex > this.currentIndex && toIndex <= this.currentIndex) {
      this.currentIndex++;
    }

    this.notify();
  }

  clear() {
    this.items = [];
    this.currentIndex = -1;
    this.waiting = false;
    this.shuffleIndices = [];
    this.shufflePointer = -1;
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
    if (this.waiting && !isShuffle) return true;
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
    if (this.waiting && !isShuffle) return this.select(this.currentIndex);

    if (repeatMode === "one" && !this.waiting) {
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
      this.waiting = false;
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
    const waited = this.waiting;
    this.waiting = false;

    if (isShuffle) {
      if (waited && this.shufflePointer >= 0) {
        this.currentIndex = this.shuffleIndices[this.shufflePointer]; // the one before the gap
      } else if (this.shufflePointer > 0) {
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
    this.shufflePointer = this.items.length ? 0 : -1;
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
