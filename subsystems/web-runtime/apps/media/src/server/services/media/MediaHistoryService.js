export class MediaHistoryService {
  constructor(appServer, db) {
    this.appServer = appServer;
    this.db = db;
  }

  async recordPlay({ mediaId = null, sourceUri, sourceKind, title, subtitle = "", position = 0, duration = 0, completed = 0 }) {
    if (!sourceUri) return;
    const id = `hist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date().toISOString();

    await this.db.run(`
      INSERT INTO play_history (id, media_id, source_uri, source_kind, title, subtitle, played_at, position, duration, completed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, mediaId, sourceUri, sourceKind, title, subtitle, now, position, duration, completed ? 1 : 0]);

    // Trim history to 300 items max
    await this.db.run(`
      DELETE FROM play_history
      WHERE id NOT IN (SELECT id FROM play_history ORDER BY played_at DESC LIMIT 300)
    `);
  }

  async getRecentHistory({ limit = 40 } = {}) {
    const rows = await this.db.all(`
      SELECT * FROM play_history
      ORDER BY played_at DESC
      LIMIT ?
    `, [limit]) || [];

    return rows.map(r => ({
      id: r.id,
      mediaId: r.media_id,
      sourceUri: r.source_uri,
      sourceKind: r.source_kind,
      title: r.title,
      subtitle: r.subtitle || "",
      playedAt: r.played_at,
      position: r.position,
      duration: r.duration,
      completed: Boolean(r.completed)
    }));
  }

  async saveResumePoint({ sourceUri, title, kind, position, duration }) {
    if (!sourceUri) return false;

    // If near end (>95% or remaining < 15s for long video), clear resume point
    if (duration > 0 && (position / duration > 0.95 || (duration - position < 15 && duration > 60))) {
      await this.clearResumePoint(sourceUri);
      return false;
    }

    // Ignore very short starts (<10 seconds)
    if (position < 10) {
      return false;
    }

    const now = new Date().toISOString();
    await this.db.run(`
      INSERT INTO resume_points (source_uri, title, kind, position, duration, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_uri) DO UPDATE SET
        title = excluded.title,
        kind = excluded.kind,
        position = excluded.position,
        duration = excluded.duration,
        updated_at = excluded.updated_at
    `, [sourceUri, title || "Untitled", kind || "video", position, duration, now]);

    return true;
  }

  async getResumePoint(sourceUri) {
    const row = await this.db.get("SELECT * FROM resume_points WHERE source_uri = ?", [sourceUri]);
    if (!row) return null;
    return {
      sourceUri: row.source_uri,
      title: row.title,
      kind: row.kind,
      position: row.position,
      duration: row.duration,
      updatedAt: row.updated_at
    };
  }

  async getContinueWatching({ limit = 20 } = {}) {
    const rows = await this.db.all(`
      SELECT * FROM resume_points
      ORDER BY updated_at DESC
      LIMIT ?
    `, [limit]) || [];

    return rows.map(r => ({
      sourceUri: r.source_uri,
      title: r.title,
      kind: r.kind,
      position: r.position,
      duration: r.duration,
      updatedAt: r.updated_at,
      progressPercent: r.duration > 0 ? Math.round((r.position / r.duration) * 100) : 0
    }));
  }

  async clearResumePoint(sourceUri) {
    await this.db.run("DELETE FROM resume_points WHERE source_uri = ?", [sourceUri]);
    return true;
  }
}
