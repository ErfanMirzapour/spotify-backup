// Versioned SpotifyBackupV1 schema + validation.

export const BACKUP_SCHEMA_VERSION = 1;

export interface BackupArtistRef {
  id: string | null;
  name: string;
  uri: string | null;
}

export interface LikedSong {
  uri: string;
  id: string | null;
  name: string;
  artists: BackupArtistRef[];
  album: { id: string | null; name: string; uri: string | null; releaseDate: string | null };
  durationMs: number | null;
  explicit: boolean;
  isrc: string | null;
  spotifyUrl: string | null;
  addedAt: string | null;
}

export interface SavedAlbum {
  id: string;
  uri: string;
  name: string;
  artists: BackupArtistRef[];
  totalTracks: number | null;
  releaseDate: string | null;
  spotifyUrl: string | null;
  addedAt: string | null;
}

export interface FollowedArtist {
  id: string;
  uri: string;
  name: string;
  genres: string[];
  followers: number | null;
  spotifyUrl: string | null;
}

export interface PlaylistItem {
  position: number;
  uri: string | null;
  id: string | null;
  kind: "track" | "episode" | "local" | "unknown";
  name: string | null;
  artists: BackupArtistRef[];
  albumName: string | null;
  durationMs: number | null;
  explicit: boolean | null;
  isrc: string | null;
  spotifyUrl: string | null;
  addedAt: string | null;
  addedBy: string | null;
  unavailable: boolean;
  isLocal: boolean;
}

export interface BackupPlaylist {
  id: string;
  uri: string;
  name: string;
  description: string | null;
  public: boolean | null;
  collaborative: boolean;
  owner: { id: string; displayName: string | null };
  snapshotId: string | null;
  trackCount: number;
  spotifyUrl: string | null;
  items: PlaylistItem[];
  itemsTruncated: boolean;
}

export interface FollowedPlaylistMeta {
  id: string;
  uri: string;
  name: string;
  description: string | null;
  public: boolean | null;
  collaborative: boolean;
  owner: { id: string; displayName: string | null };
  snapshotId: string | null;
  trackCount: number;
  spotifyUrl: string | null;
  access: "metadata-only";
  note: string;
}

export interface SpotifyBackupV1 {
  version: 1;
  exportedAt: string;
  exporter: string;
  source: {
    id: string;
    displayName: string | null;
    country: string | null;
    product: string | null;
  };
  counts: {
    likedSongs: number;
    savedAlbums: number;
    followedArtists: number;
    ownedPlaylists: number;
    followedPlaylistsMeta: number;
    playlistItems: number;
  };
  completeness: Record<"likedSongs" | "savedAlbums" | "followedArtists" | "playlists", "complete" | "partial">;
  warnings: string[];
  likedSongs: LikedSong[];
  savedAlbums: SavedAlbum[];
  followedArtists: FollowedArtist[];
  playlists: BackupPlaylist[];
  followedPlaylistsMeta: FollowedPlaylistMeta[];
}

export function emptyBackup(source: SpotifyBackupV1["source"]): SpotifyBackupV1 {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    exporter: "spotify-local-backup/1.0",
    source,
    counts: {
      likedSongs: 0,
      savedAlbums: 0,
      followedArtists: 0,
      ownedPlaylists: 0,
      followedPlaylistsMeta: 0,
      playlistItems: 0,
    },
    completeness: { likedSongs: "complete", savedAlbums: "complete", followedArtists: "complete", playlists: "complete" },
    warnings: [],
    likedSongs: [],
    savedAlbums: [],
    followedArtists: [],
    playlists: [],
    followedPlaylistsMeta: [],
  };
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  summary: string;
}

/** Validate an unknown parsed object as SpotifyBackupV1. Never throws. */
export function validateBackup(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof input !== "object" || input === null) {
    return { ok: false, errors: ["backup.json is not an object"], summary: "Invalid archive" };
  }
  const b = input as Record<string, unknown>;
  if (b.version !== 1) errors.push(`Unsupported schema version: ${String(b.version)} (expected 1)`);
  if (typeof b.exportedAt !== "string") errors.push("Missing exportedAt");
  const source = b.source as Record<string, unknown> | undefined;
  if (!source || typeof source.id !== "string") errors.push("Missing source.id");
  for (const key of ["likedSongs", "savedAlbums", "followedArtists", "playlists", "followedPlaylistsMeta"] as const) {
    if (!Array.isArray(b[key])) errors.push(`Missing array: ${key}`);
  }
  if (typeof b.counts !== "object" || b.counts === null) errors.push("Missing counts");
  const ok = errors.length === 0;
  let summary = "Invalid archive";
  if (ok) {
    const bb = b as unknown as SpotifyBackupV1;
    summary = `${bb.likedSongs.length} liked songs · ${bb.savedAlbums.length} albums · ${bb.followedArtists.length} artists · ${bb.playlists.length} playlists (+${bb.followedPlaylistsMeta.length} followed metadata-only)`;
  }
  return { ok, errors, summary };
}
