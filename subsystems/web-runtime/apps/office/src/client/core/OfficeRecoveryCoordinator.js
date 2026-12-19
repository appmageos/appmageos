export class OfficeRecoveryCoordinator {
  constructor(controller) {
    this.controller = controller;
    this.debounceTimers = new Map();
    this.checkpointInterval = null;
    this.DEBOUNCE_MS = 2000;
    this.CHECKPOINT_MS = 15000;
  }

  get shellBase() {
    return this.controller.shellApp;
  }

  start() {
    if (this.checkpointInterval) return;
    this.checkpointInterval = setInterval(() => this.checkpointAllDirty(), this.CHECKPOINT_MS);
  }

  stop() {
    if (this.checkpointInterval) {
      clearInterval(this.checkpointInterval);
      this.checkpointInterval = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
  }

  notifyDirty(session) {
    if (!session || !session.dirty) return;
    if (this.debounceTimers.has(session.id)) {
      clearTimeout(this.debounceTimers.get(session.id));
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(session.id);
      void this.snapshotSession(session);
    }, this.DEBOUNCE_MS);
    this.debounceTimers.set(session.id, timer);
  }

  async snapshotSession(session) {
    if (!session || !session.dirty || !session.engineAdapter) return;
    try {
      const snapshotData = await session.engineAdapter.createRecoverySnapshot();
      if (!snapshotData) return;

      await this.shellBase.rpc("OfficeRpc.saveRecoverySnapshot", {
        sessionId: session.id,
        path: session.path,
        title: session.title,
        type: session.type,
        format: session.format,
        timestamp: Date.now(),
        data: snapshotData
      });
      this.controller.log.debug(`Saved recovery snapshot for ${session.title} (${session.id})`);
    } catch (err) {
      this.controller.log.warn(`Failed to snapshot session ${session.id}:`, err);
    }
  }

  async checkpointAllDirty() {
    for (const session of this.controller.state.sessions.values()) {
      if (session.dirty) {
        await this.snapshotSession(session);
      }
    }
  }

  async clearSnapshot(sessionId) {
    if (this.debounceTimers.has(sessionId)) {
      clearTimeout(this.debounceTimers.get(sessionId));
      this.debounceTimers.delete(sessionId);
    }
    try {
      await this.shellBase.rpc("OfficeRpc.clearRecoverySnapshot", { sessionId });
    } catch {
      // Ignored
    }
  }

  async listAvailableRecoveries() {
    try {
      const res = await this.shellBase.rpc("OfficeRpc.listRecoverySnapshots", {});
      return res?.snapshots || [];
    } catch (err) {
      this.controller.log.warn("Failed to check recovery snapshots:", err);
      return [];
    }
  }

  async restoreSnapshot(snapshot) {
    return await this.controller.restoreFromRecovery(snapshot);
  }
}
