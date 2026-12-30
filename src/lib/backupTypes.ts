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

type Check = (value: unknown, path: string) => string | undefined;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(expected: string, test: (value: unknown) => boolean): Check {
  return (value, path) => test(value) ? undefined : `${path} must be ${expected}`;
}

function object(fields: Record<string, Check>): Check {
  return (value, path) => {
    if (!record(value)) return `${path} must be an object`;
    for (const [key, check] of Object.entries(fields)) {
      const error = check(value[key], `${path}.${key}`);
      if (error) return error;
    }
  };
}

function array(check: Check): Check {
  return (value, path) => {
    if (!Array.isArray(value)) return `${path} must be an array`;
    for (const [index, item] of value.entries()) {
      const error = check(item, `${path}[${index}]`);
      if (error) return error;
    }
  };
}

const string = field("a string", (v) => typeof v === "string");
const boolean = field("a boolean", (v) => typeof v === "boolean");
const count = field("a non-negative integer", (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
const id = field("a Spotify ID", (v) => typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v));
const nullable = (check: Check): Check => (value, path) => value == null ? undefined : check(value, path);
const text = nullable(string);
const number = nullable(count);
const status = field('"complete" or "partial"', (v) => v === "complete" || v === "partial");
const artistRefs = array(object({ id: text, name: string, uri: text }));

function spotifyUri(kind: string, allowEmpty = false): Check {
  const pattern = new RegExp(`^spotify:${kind}:[A-Za-z0-9_-]+$`);
  return field(`a Spotify ${kind} URI`, (v) => typeof v === "string" && (pattern.test(v) || (allowEmpty && v === "")));
}

const playlistFields = {
  id, uri: spotifyUri("playlist"), name: string, description: text,
  public: nullable(boolean), collaborative: boolean, owner: object({ id: string, displayName: text }),
  snapshotId: text, trackCount: count, spotifyUrl: text,
};

const playlistItem: Check = (value, path) => {
  const error = checkPlaylistItem(value, path);
  if (error || !record(value)) return error;
  if (value.kind === "track" && !value.isLocal && !value.unavailable) {
    return spotifyUri("track")(value.uri, `${path}.uri`);
  }
};

const checkPlaylistItem = object({
  position: count, uri: text, id: text,
  kind: field('a playlist item kind', (v) => v === "track" || v === "episode" || v === "local" || v === "unknown"),
  name: text, artists: artistRefs, albumName: text, durationMs: number, explicit: nullable(boolean),
  isrc: text, spotifyUrl: text, addedAt: text, addedBy: text, unavailable: boolean, isLocal: boolean,
});

const backupShape = object({
  exporter: string,
  source: object({ id: field("a non-empty string", (v) => typeof v === "string" && v.length > 0), displayName: text, country: text, product: text }),
  counts: object({ likedSongs: count, savedAlbums: count, followedArtists: count, ownedPlaylists: count, followedPlaylistsMeta: count, playlistItems: count }),
  completeness: object({ likedSongs: status, savedAlbums: status, followedArtists: status, playlists: status }),
  warnings: array(string),
  likedSongs: array(object({
    uri: spotifyUri("track", true), id: nullable(id), name: string, artists: artistRefs,
    album: object({ id: text, name: string, uri: text, releaseDate: text }),
    durationMs: number, explicit: boolean, isrc: text, spotifyUrl: text, addedAt: text,
  })),
  savedAlbums: array(object({
    id, uri: spotifyUri("album", true), name: string, artists: artistRefs, totalTracks: number,
    releaseDate: text, spotifyUrl: text, addedAt: text,
  })),
  followedArtists: array(object({
    id, uri: spotifyUri("artist", true), name: string, genres: array(string), followers: number, spotifyUrl: text,
  })),
  playlists: array(object({ ...playlistFields, items: array(playlistItem), itemsTruncated: boolean })),
  followedPlaylistsMeta: array(object({
    ...playlistFields, access: field('"metadata-only"', (v) => v === "metadata-only"), note: string,
  })),
});

/** Validate an unknown parsed object before preview or restore. */
export function validateBackup(input: unknown): ValidationResult {
  const invalid = (error: string): ValidationResult => ({ ok: false, errors: [error], summary: "Invalid archive" });
  if (!record(input)) return invalid("backup.json is not an object");
  if (input.version !== BACKUP_SCHEMA_VERSION) return invalid(`Unsupported schema version (expected ${BACKUP_SCHEMA_VERSION})`);
  if (typeof input.exportedAt !== "string") return invalid("Missing exportedAt");
  if (!record(input.counts)) return invalid("Missing counts");

  const error = backupShape(input, "backup.json");
  if (error) return invalid(error);

  const b = input as unknown as SpotifyBackupV1;
  const summary = `${b.likedSongs.length} liked songs · ${b.savedAlbums.length} albums · ${b.followedArtists.length} artists · ${b.playlists.length} playlists (+${b.followedPlaylistsMeta.length} followed metadata-only)`;
  return { ok: true, errors: [], summary };
}
