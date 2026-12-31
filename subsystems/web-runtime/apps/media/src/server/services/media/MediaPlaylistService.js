export class MediaPlaylistService {
  constructor(appServer, db) {
    this.appServer = appServer;
    this.db = db;
  }

  async listPlaylists() {
    const rows = await this.db.all("SELECT * FROM playlists ORDER BY updated_at DESC") || [];
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      description: r.description || "",
      artworkUri: r.artwork_uri || "",
      itemCount: r.item_count || 0,
      duration: r.duration || 0,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  async getPlaylist(id) {
    const playlist = await this.db.get("SELECT * FROM playlists WHERE id = ?", [id]);
    if (!playlist) throw new Error("Playlist not found");

    const items = await this.db.all("SELECT * FROM playlist_items WHERE playlist_id = ? ORDER BY position ASC", [id]) || [];

    return {
      id: playlist.id,
      name: playlist.name,
      description: playlist.description || "",
      artworkUri: playlist.artwork_uri || "",
      itemCount: playlist.item_count || 0,
      duration: playlist.duration || 0,
      createdAt: playlist.created_at,
      updatedAt: playlist.updated_at,
      items: items.map(item => ({
        id: item.id,
        playlistId: item.playlist_id,
        position: item.position,
        sourceType: item.source_type,
        sourceUri: item.source_uri,
        title: item.title,
        artist: item.artist || "",
        album: item.album || "",
        duration: item.duration || 0,
        artworkUri: item.artwork_uri || "",
        addedAt: item.added_at
      }))
    };
  }

  async createPlaylist({ name, description = "" }) {
    if (!name || !name.trim()) throw new Error("Playlist name is required");
    const id = `pl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date().toISOString();

    await this.db.run(`
      INSERT INTO playlists (id, name, description, artwork_uri, item_count, duration, created_at, updated_at)
      VALUES (?, ?, ?, NULL, 0, 0, ?, ?)
    `, [id, name.trim(), description.trim(), now, now]);

    return this.getPlaylist(id);
  }

  /** Puts one item at place `to` (0 is the first). */
  async moveItem({ playlistId, itemId, to }) {
    const { items } = await this.getPlaylist(playlistId);
    const order = items.map((item) => item.id);
    const from = order.indexOf(itemId);
    if (from < 0) throw new Error("This item is not in the playlist");
    order.splice(Math.min(to, order.length - 1), 0, ...order.splice(from, 1));
    await this.db.batch([
      ...order.map((id, position) => ({ type: "run", sql: "UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND id = ?", params: [position, playlistId, id] })),
      { type: "run", sql: "UPDATE playlists SET updated_at = ? WHERE id = ?", params: [new Date().toISOString(), playlistId] }
    ]);
    return this.getPlaylist(playlistId);
  }

  async updatePlaylist({ id, name, description }) {
    if (name !== undefined && !name.trim()) throw new Error("Playlist name is required");
    const now = new Date().toISOString();
    await this.db.run(`
      UPDATE playlists
      SET name = COALESCE(?, name),
          description = COALESCE(?, description),
          updated_at = ?
      WHERE id = ?
    `, [name?.trim() ?? null, description?.trim() ?? null, now, id]);

    return this.getPlaylist(id);
  }

  async deletePlaylist(id) {
    await this.db.batch([
      { type: "run", sql: "DELETE FROM playlist_items WHERE playlist_id = ?", params: [id] },
      { type: "run", sql: "DELETE FROM playlists WHERE id = ?", params: [id] }
    ]);
    return true;
  }

  async addItem({ playlistId, sourceUri, title, artist = "", album = "", duration = 0, artworkUri = "" }) {
    await this.getPlaylist(playlistId); // a playlist that is gone says so, instead of keeping the song nowhere
    const now = new Date().toISOString();
    const itemId = `pli_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const maxPosRow = await this.db.get("SELECT MAX(position) as max_pos FROM playlist_items WHERE playlist_id = ?", [playlistId]);
    const nextPos = (maxPosRow?.max_pos !== null && maxPosRow?.max_pos !== undefined) ? maxPosRow.max_pos + 1 : 0;

    const sourceType = sourceUri.startsWith("http") ? "url" : (sourceUri.startsWith("manual_") ? "radio" : "local");

    await this.db.run(`
      INSERT INTO playlist_items (
        id, playlist_id, position, source_type, source_uri, title, artist, album, duration, artwork_uri, added_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [itemId, playlistId, nextPos, sourceType, sourceUri, title || "Untitled", artist, album, duration, artworkUri, now]);

    await this._refreshPlaylistStats(playlistId);
    return this.getPlaylist(playlistId);
  }

  async removeItem({ playlistId, itemId }) {
    await this.db.run("DELETE FROM playlist_items WHERE playlist_id = ? AND id = ?", [playlistId, itemId]);
    await this._refreshPlaylistStats(playlistId);
    return this.getPlaylist(playlistId);
  }

  async _refreshPlaylistStats(playlistId) {
    const stats = await this.db.get(`
      SELECT COUNT(*) as item_count, SUM(duration) as total_duration, MAX(artwork_uri) as art
      FROM playlist_items
      WHERE playlist_id = ?
    `, [playlistId]);

    const now = new Date().toISOString();
    await this.db.run(`
      UPDATE playlists
      SET item_count = ?, duration = ?, artwork_uri = ?, updated_at = ?
      WHERE id = ?
    `, [stats?.item_count || 0, stats?.total_duration || 0, stats?.art || null, now, playlistId]);
  }

  async exportM3u(playlistId) {
    const playlist = await this.getPlaylist(playlistId);
    const line = (text) => String(text ?? "").replace(/[\r\n]+/gu, " "); // a name with a line break would become an entry
    let m3u = "#EXTM3U\n";
    m3u += `#PLAYLIST:${line(playlist.name)}\n\n`;

    for (const item of playlist.items) {
      const dur = Math.round(item.duration);
      const artistTitle = item.artist ? `${item.artist} - ${item.title}` : item.title;
      m3u += `#EXTINF:${dur},${line(artistTitle)}\n${item.sourceUri}\n`;
    }

    return m3u;
  }
}
