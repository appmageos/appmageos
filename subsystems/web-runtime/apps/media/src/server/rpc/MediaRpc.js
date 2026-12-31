import { readSubtitle, subtitlesBeside } from "../services/media/MediaSubtitles.js";
import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { handedOn } from "../../../../system-ui-server/src/server/helpers/open-places.js";

// Lists come in pages: ask again with a higher offset until a page is not full.
const PAGE_LIMIT = z.number().int().min(1).max(1000).optional();
const PAGE_OFFSET = z.number().int().min(0).optional();

export default class MediaRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Media"];

  async service() {
    return this.appServer.getService("MediaService");
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get Media Home state including continue watching, recent items, radio highlights and library overview",
    schema: z.object({
      locale: z.string().optional()
    }).optional()
  })
  async getHomeState({ locale = "en" } = {}) {
    const s = await this.service();
    const [continueWatching, recentHistory, radioHome, albums, songs] = await Promise.all([
      s.history.getContinueWatching({ limit: 6 }).catch(() => []),
      s.history.getRecentHistory({ limit: 10 }).catch(() => []),
      s.radio.getRadioHome(locale).catch(() => ({ popular: [], favorites: [], local: [] })),
      s.library.getAlbums({ limit: 6 }).catch(() => []),
      s.library.getSongs({ limit: 8, sort: "recent" }).catch(() => [])
    ]);

    return {
      continueWatching,
      recentHistory,
      radioPopular: radioHome.popular || [],
      radioLocal: radioHome.local || [],
      radioFavorites: radioHome.favorites || [],
      recentAlbums: albums,
      recentSongs: songs
    };
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Query indexed songs in music library",
    schema: z.object({
      artist: z.string().optional(),
      album: z.string().optional(),
      genre: z.string().optional(),
      search: z.string().optional(),
      limit: PAGE_LIMIT,
      offset: PAGE_OFFSET,
      sort: z.string().optional()
    }).optional()
  })
  async getSongs(params = {}) {
    const s = await this.service();
    return s.library.getSongs(params);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Query indexed music albums",
    schema: z.object({
      search: z.string().optional(),
      limit: PAGE_LIMIT,
      offset: PAGE_OFFSET
    }).optional()
  })
  async getAlbums(params = {}) {
    const s = await this.service();
    return s.library.getAlbums(params);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Query indexed music artists",
    schema: z.object({
      search: z.string().optional(),
      limit: PAGE_LIMIT,
      offset: PAGE_OFFSET
    }).optional()
  })
  async getArtists(params = {}) {
    const s = await this.service();
    return s.library.getArtists(params);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Query music genres catalog",
    schema: z.object({}).optional()
  })
  async getGenres() {
    const s = await this.service();
    return s.library.getGenres();
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Query indexed video items",
    schema: z.object({
      search: z.string().optional(),
      limit: PAGE_LIMIT,
      offset: PAGE_OFFSET
    }).optional()
  })
  async getVideos(params = {}) {
    const s = await this.service();
    return s.library.getVideos(params);
  }

  @rpcMethod({ permission: "media.read", risk: "local-write", everyday: true,
    description: "Look for new, changed and deleted files in the library's folders and wait for the answer (added, updated, removed)",
    schema: z.object({
      ifOlderThanSeconds: z.number().int().min(0).max(86400).optional().describe("Do nothing when the last scan is newer")
    }).optional()
  })
  async scanLibrary(params = {}) {
    const s = await this.service();
    return s.library.scanLibrary(params);
  }

  @rpcMethod({ paths: { path: "read" }, permission: "system-only",
    description: "Add a folder to indexed media locations",
    schema: z.object({
      path: z.string(),
      kind: z.string().optional()
    })
  })
  async addLibraryFolder({ path: folderPath, kind = "all" }) {
    const s = await this.service();
    return s.library.addLibraryFolder(folderPath, kind);
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only", risk: "local-write",
    description: "Take a folder out of the media library; its files stay on the disk",
    intents: ["remove a folder from my music library"],
    check: "MediaRpc.getLibraryFolders",
    schema: z.object({ path: z.string() })
  })
  async removeLibraryFolder({ path: folderPath }) {
    const s = await this.service();
    return s.library.removeLibraryFolder(folderPath);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get list of indexed library folders",
    schema: z.object({}).optional()
  })
  async getLibraryFolders() {
    const s = await this.service();
    return s.library.getLibraryFolders();
  }

  @rpcMethod({ risk: "read", paths: { uri: "read" }, destinations: { uri: "fetch" }, permission: "system-only",
    description: "Resolve local file path or network URL to streaming endpoint",
    schema: z.object({
      uri: z.string(),
      details: z.boolean().optional().describe("Wait for title, artist, cover and length of a file the library doesn't know")
    })
  })
  async resolveResource({ uri, details = false }) {
    const s = await this.service();
    return s.resource.resolveResource(uri, { details });
  }

  @rpcMethod({ paths: { uri: "read" }, destinations: { uri: "fetch" }, permission: "system-only",
    risk: "read",
    description: "Parse playlist file (.m3u, .pls) into array of tracks",
    schema: z.object({
      uri: z.string()
    })
  })
  async parsePlaylist({ uri }) {
    const s = await this.service();
    return s.resource.parsePlaylist(uri);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get Radio Home station sections and user favorites",
    schema: z.object({
      locale: z.string().optional()
    }).optional()
  })
  async getRadioHome({ locale = "en" } = {}) {
    const s = await this.service();
    return s.radio.getRadioHome(locale);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Search radio stations by name, tag, country, or language",
    schema: z.object({
      name: z.string().optional(),
      tag: z.string().optional(),
      country: z.string().optional(),
      countrycode: z.string().optional(),
      language: z.string().optional(),
      limit: PAGE_LIMIT
    })
  })
  async searchRadio(params) {
    const s = await this.service();
    return s.radio.searchStations(params);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get radio stations by category filter",
    schema: z.object({
      type: z.enum(["country", "language", "tag"]),
      value: z.string(),
      limit: PAGE_LIMIT
    })
  })
  async getRadioStations({ type, value, limit = 40 }) {
    const s = await this.service();
    if (type === "country") return s.radio.getStationsByCountry(value, limit);
    if (type === "language") return s.radio.getStationsByLanguage(value, limit);
    if (type === "tag") return s.radio.getStationsByTag(value, limit);
    return [];
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get Radio catalog taxonomy of countries, languages, and tags",
    schema: z.object({}).optional()
  })
  async getRadioCategories() {
    const s = await this.service();
    return s.radio.getCategories();
  }

  @rpcMethod({ destinations: { "station.url": "fetch" }, permission: "media.write",
    risk: "local-write",
    description: "Add a radio station to favorites",
    schema: z.object({
      station: z.any()
    })
  })
  async favoriteRadio({ station }) {
    const s = await this.service();
    return s.radio.addFavorite(station);
  }

  @rpcMethod({ destinations: { "station.url": "fetch" }, permission: "media.write",
    description: "Add a radio station to favorites (alias)",
    schema: z.object({
      station: z.any()
    })
  })
  async addRadioFavorite(params) {
    return this.favoriteRadio(params);
  }

  @rpcMethod({ permission: "media.write",
    risk: "local-write",
    description: "Remove a radio station from favorites",
    schema: z.object({
      stationuuid: z.string()
    })
  })
  async unfavoriteRadio({ stationuuid }) {
    const s = await this.service();
    return s.radio.removeFavorite(stationuuid);
  }

  @rpcMethod({ permission: "media.write",
    description: "Remove a radio station from favorites (alias)",
    schema: z.object({
      stationuuid: z.string()
    })
  })
  async removeRadioFavorite(params) {
    return this.unfavoriteRadio(params);
  }

  @rpcMethod({ destinations: { url: "fetch" }, permission: "media.write",
    description: "Add a manual custom radio station URL",
    schema: z.object({
      name: z.string(),
      url: z.string(),
      genre: z.string().optional(),
      country: z.string().optional()
    })
  })
  async addManualStation(params) {
    const s = await this.service();
    return s.radio.addManualStation(params);
  }

  @rpcMethod({ risk: "local-write", everyday: true, permission: "media.write",
    description: "Record radio station click for Radio Browser popularity",
    schema: z.object({
      stationuuid: z.string()
    })
  })
  async recordRadioClick({ stationuuid }) {
    const s = await this.service();
    return s.radio.recordStationClick(stationuuid);
  }

  @rpcMethod({ paths: { uri: "read" }, risk: "read", permission: "media.read",
    description: "List the subtitle files that lie beside a video file (path, language, label)",
    schema: z.object({ uri: z.string().max(4096) })
  })
  async listSubtitles({ uri }) {
    return subtitlesBeside((await this.service()).resource.resolveLocalPath(uri));
  }

  @rpcMethod({ paths: { uri: "read" }, risk: "read", permission: "media.read",
    description: "Read a subtitle file (.srt or .vtt) as WebVTT text",
    schema: z.object({ uri: z.string().max(4096) })
  })
  async readSubtitle({ uri }) {
    return { vtt: await readSubtitle((await this.service()).resource.resolveLocalPath(uri)) };
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "List all custom user playlists",
    schema: z.object({}).optional()
  })
  async listPlaylists() {
    const s = await this.service();
    return s.playlists.listPlaylists();
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get all custom user playlists (alias to listPlaylists)",
    schema: z.object({}).optional()
  })
  async getPlaylists() {
    return this.listPlaylists();
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get details and track items for a playlist",
    schema: z.object({
      id: z.string()
    })
  })
  async getPlaylist({ id }) {
    const s = await this.service();
    return s.playlists.getPlaylist(id);
  }

  @rpcMethod({ permission: "media.write",
    description: "Create a new playlist",
    schema: z.object({
      name: z.string(),
      description: z.string().optional()
    })
  })
  async createPlaylist(params) {
    const s = await this.service();
    return s.playlists.createPlaylist(params);
  }

  @rpcMethod({ permission: "media.write",
    description: "Update playlist name or description",
    schema: z.object({
      id: z.string(),
      name: z.string().optional(),
      description: z.string().optional()
    })
  })
  async updatePlaylist(params) {
    const s = await this.service();
    return s.playlists.updatePlaylist(params);
  }

  @rpcMethod({ permission: "media.write",
    description: "Delete a playlist",
    schema: z.object({
      id: z.string()
    })
  })
  async deletePlaylist({ id }) {
    const s = await this.service();
    return s.playlists.deletePlaylist(id);
  }

  @rpcMethod({ paths: { sourceUri: "read", artworkUri: "read" }, destinations: { sourceUri: "fetch", artworkUri: "fetch" }, permission: "media.write",
    description: "Add an item to a playlist",
    schema: z.object({
      playlistId: z.string(),
      sourceUri: z.string(),
      title: z.string(),
      artist: z.string().optional(),
      album: z.string().optional(),
      duration: z.number().optional(),
      artworkUri: z.string().optional()
    })
  })
  async addPlaylistItem(params) {
    const s = await this.service();
    return s.playlists.addItem({ ...params, sourceUri: await handedOn(params.sourceUri), ...(params.artworkUri ? { artworkUri: await handedOn(params.artworkUri) } : {}) });
  }

  @rpcMethod({ permission: "media.write",
    description: "Remove an item from a playlist",
    schema: z.object({
      playlistId: z.string(),
      itemId: z.string()
    })
  })
  async removePlaylistItem(params) {
    const s = await this.service();
    return s.playlists.removeItem(params);
  }

  @rpcMethod({ permission: "media.write",
    description: "Move an item to another place in a playlist (0 is the first)",
    check: "MediaRpc.getPlaylist",
    schema: z.object({
      playlistId: z.string(),
      itemId: z.string(),
      to: z.number().int().min(0)
    })
  })
  async movePlaylistItem(params) {
    const s = await this.service();
    return s.playlists.moveItem(params);
  }

  @rpcMethod({ permission: "system-only",
    description: "Export playlist content as standard M3U",
    schema: z.object({
      id: z.string()
    })
  })
  async exportPlaylistM3u({ id }) {
    const s = await this.service();
    return s.playlists.exportM3u(id);
  }

  @rpcMethod({ risk: "local-write", everyday: true, destinations: { sourceUri: "fetch" }, permission: "media.write",
    description: "Record playback history entry",
    schema: z.object({
      mediaId: z.string().optional(),
      sourceUri: z.string(),
      sourceKind: z.string(),
      title: z.string(),
      subtitle: z.string().optional(),
      position: z.number().optional(),
      duration: z.number().optional(),
      completed: z.boolean().optional()
    })
  })
  async recordPlay(params) {
    const s = await this.service();
    return s.history.recordPlay(params);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get recent playback history",
    schema: z.object({
      limit: PAGE_LIMIT
    }).optional()
  })
  async getRecentHistory({ limit = 30 } = {}) {
    const s = await this.service();
    return s.history.getRecentHistory({ limit });
  }

  @rpcMethod({ destinations: { sourceUri: "fetch" }, permission: "media.write",
    description: "Save resume point for video or long audio",
    schema: z.object({
      sourceUri: z.string(),
      title: z.string(),
      kind: z.string().optional(),
      position: z.number(),
      duration: z.number()
    })
  })
  async saveResumePoint(params) {
    const s = await this.service();
    return s.history.saveResumePoint(params);
  }

  @rpcMethod({ risk: "read", destinations: { sourceUri: "none" }, permission: "media.read",
    description: "Get resume point for a media URI",
    schema: z.object({
      sourceUri: z.string()
    })
  })
  async getResumePoint({ sourceUri }) {
    const s = await this.service();
    return s.history.getResumePoint(sourceUri);
  }

  @rpcMethod({ risk: "read", permission: "media.read",
    description: "Get continue watching video items",
    schema: z.object({
      limit: PAGE_LIMIT
    }).optional()
  })
  async getContinueWatching({ limit = 20 } = {}) {
    const s = await this.service();
    return s.history.getContinueWatching({ limit });
  }

  @rpcMethod({ destinations: { sourceUri: "none" }, permission: "media.write",
    description: "Clear a resume point",
    schema: z.object({
      sourceUri: z.string()
    })
  })
  async clearResumePoint({ sourceUri }) {
    const s = await this.service();
    return s.history.clearResumePoint(sourceUri);
  }
}
