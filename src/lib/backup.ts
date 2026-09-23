// Backup orchestration: fetch every category with pagination, cancellation, partial-failure support.
import { apiJson, fetchAllFollowedArtists, fetchAllPages } from "./spotifyApi";
import {
  BACKUP_SCHEMA_VERSION,
  emptyBackup,
  type BackupPlaylist,
  type FollowedArtist,
  type LikedSong,
  type PlaylistItem,
  type SavedAlbum,
  type SpotifyBackupV1,
} from "./backupTypes";

export interface BackupProgress {
  stage: string;
  done: number;
  total: number | null;
  warnings: string[];
}

export type ProgressCb = (p: BackupProgress) => void;

// ---- Spotify raw shapes (subset) ----
interface RawTrack {
  id: string | null;
  uri: string;
  name: string;
  artists: { id: string | null; name: string; uri: string }[];
  album?: { id: string | null; name: string; uri: string; release_date?: string };
  duration_ms: number;
  explicit: boolean;
  external_ids?: { isrc?: string };
  external_urls?: { spotify?: string };
  is_local?: boolean;
  type?: string;
  episode?: boolean;
}
interface RawSavedTrack {
  added_at: string;
  track: RawTrack | null;
}
interface RawSavedAlbum {
  added_at: string;
  album: {
    id: string;
    uri: string;
    name: string;
    artists: { id: string | null; name: string; uri: string }[];
    total_tracks: number;
    release_date?: string;
    external_urls?: { spotify?: string };
  };
}
interface RawArtist {
  id: string;
  uri: string;
  name: string;
  genres?: string[];
  followers?: { total?: number };
  external_urls?: { spotify?: string };
}
interface RawPlaylist {
  id: string;
  uri: string;
  name: string;
  description: string | null;
  public: boolean | null;
  collaborative?: boolean;
  // Spotify usually includes owner/tracks, but shared or restricted playlist
  // objects can come back without them — treat as optional and degrade
  // gracefully instead of failing the entire Playlists category.
  owner?: { id: string; display_name?: string } | null;
  snapshot_id?: string | null;
  // Feb 2026 API renamed playlist contents `tracks` -> `items` and omits the
  // field entirely for playlists the user doesn't own/collaborate on.
  tracks?: { total?: number } | null;
  items?: { total?: number } | null;
  external_urls?: { spotify?: string };
}
interface RawPlaylistItem {
  added_at: string | null;
  added_by?: { id?: string } | null;
  // Feb 2026 shape uses `item`; pre-2026 responses use `track`. Read both.
  item?: (RawTrack & { is_local?: boolean }) | null;
  track?: (RawTrack & { is_local?: boolean }) | null;
}

export interface MeProfile {
  id: string;
  display_name: string | null;
  country?: string;
  product?: string;
}

function check(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Backup cancelled", "AbortError");
}

/** Spotify's track total for a playlist, tolerant of missing `tracks` objects. */
function playlistTrackCount(p: RawPlaylist): number {
  for (const container of [p.items, p.tracks]) {
    const t = container?.total;
    if (typeof t === "number" && Number.isFinite(t)) return t;
  }
  return 0;
}

function playlistOwner(p: RawPlaylist): { id: string; displayName: string | null } {
  return { id: p.owner?.id ?? "unknown", displayName: p.owner?.display_name ?? null };
}

function isEndpointGone(e: unknown): boolean {
  const s = (e as { status?: number })?.status;
  return s === 404 || s === 405;
}

/**
 * Fetch one playlist's items. Feb 2026 Dev Mode apps must use
 * GET /playlists/{id}/items (the old /tracks path answers 403 there);
 * fall back to the legacy path only if the new one looks unknown (404/405).
 * No `fields` filter: full objects avoid fields-syntax rejections.
 */
async function fetchPlaylistItems(
  playlistId: string,
  signal: AbortSignal | undefined,
  fetchPages: typeof fetchAllPages,
): Promise<RawPlaylistItem[]> {
  try {
    return await fetchPages<RawPlaylistItem>(`/playlists/${playlistId}/items?limit=50&additional_types=episode`, {
      signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    if (isEndpointGone(e)) {
      return await fetchPages<RawPlaylistItem>(`/playlists/${playlistId}/tracks?limit=50`, { signal });
    }
    throw e;
  }
}

function isOwnedOrCollaborative(p: RawPlaylist, meId: string): boolean {
  return p.owner?.id === meId || p.collaborative === true;
}

export async function fetchBackup(
  signal: AbortSignal | undefined,
  onProgress: ProgressCb,
  api?: { apiJson: typeof apiJson; fetchAllPages: typeof fetchAllPages; fetchAllFollowedArtists: typeof fetchAllFollowedArtists },
): Promise<SpotifyBackupV1> {
  const j = api?.apiJson ?? apiJson;
  const pages = api?.fetchAllPages ?? fetchAllPages;
  const followed = api?.fetchAllFollowedArtists ?? fetchAllFollowedArtists;
  const warnings: string[] = [];
  const fail = (category: string, e: unknown) => {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    const msg = e instanceof Error ? e.message : String(e);
    warnings.push(`${category} incomplete: ${msg}`);
  };

  onProgress({ stage: "Reading account profile", done: 0, total: null, warnings: [...warnings] });
  const me = await j<MeProfile>("/me", { signal });
  const backup = emptyBackup({
    id: me.id,
    displayName: me.display_name ?? null,
    country: me.country ?? null,
    product: me.product ?? null,
  });
  backup.version = BACKUP_SCHEMA_VERSION as 1;

  // Liked songs
  try {
    onProgress({ stage: "Backing up liked songs", done: 0, total: null, warnings: [...warnings] });
    const items = await pages<RawSavedTrack>("/me/tracks?limit=50", { signal }, (_it, p) =>
      onProgress({ stage: "Backing up liked songs", done: (p + 1) * 50, total: null, warnings: [...warnings] }),
    );
    backup.likedSongs = items.map((it): LikedSong => {
      const t = it.track;
      if (!t) {
        return {
          uri: "",
          id: null,
          name: "[removed]",
          artists: [],
          album: { id: null, name: "", uri: null, releaseDate: null },
          durationMs: null,
          explicit: false,
          isrc: null,
          spotifyUrl: null,
          addedAt: it.added_at ?? null,
        };
      }
      return {
        uri: t.uri,
        id: t.id,
        name: t.name,
        artists: (t.artists ?? []).map((a) => ({ id: a.id ?? null, name: a.name, uri: a.uri ?? null })),
        album: {
          id: t.album?.id ?? null,
          name: t.album?.name ?? "",
          uri: t.album?.uri ?? null,
          releaseDate: t.album?.release_date ?? null,
        },
        durationMs: t.duration_ms ?? null,
        explicit: !!t.explicit,
        isrc: t.external_ids?.isrc ?? null,
        spotifyUrl: t.external_urls?.spotify ?? null,
        addedAt: it.added_at ?? null,
      };
    });
  } catch (e) {
    fail("Liked songs", e);
    backup.completeness.likedSongs = "partial";
  }
  check(signal);

  // Saved albums
  try {
    onProgress({ stage: "Backing up saved albums", done: 0, total: null, warnings: [...warnings] });
    const items = await pages<RawSavedAlbum>("/me/albums?limit=50", { signal });
    backup.savedAlbums = items.map((it): SavedAlbum => ({
      id: it.album.id,
      uri: it.album.uri,
      name: it.album.name,
      artists: (it.album.artists ?? []).map((a) => ({ id: a.id ?? null, name: a.name, uri: a.uri ?? null })),
      totalTracks: it.album.total_tracks ?? null,
      releaseDate: it.album.release_date ?? null,
      spotifyUrl: it.album.external_urls?.spotify ?? null,
      addedAt: it.added_at ?? null,
    }));
  } catch (e) {
    fail("Saved albums", e);
    backup.completeness.savedAlbums = "partial";
  }
  check(signal);

  // Followed artists
  try {
    onProgress({ stage: "Backing up followed artists", done: 0, total: null, warnings: [...warnings] });
    const items = await followed<RawArtist>({ signal });
    backup.followedArtists = items.map(
      (a): FollowedArtist => ({
        id: a.id,
        uri: a.uri,
        name: a.name,
        genres: a.genres ?? [],
        followers: a.followers?.total ?? null,
        spotifyUrl: a.external_urls?.spotify ?? null,
      }),
    );
  } catch (e) {
    fail("Followed artists", e);
    backup.completeness.followedArtists = "partial";
  }
  check(signal);

  // Playlists
  try {
    onProgress({ stage: "Listing playlists", done: 0, total: null, warnings: [...warnings] });
    const all = await pages<RawPlaylist>("/me/playlists?limit=50", { signal });
    // Drop null/malformed entries individually instead of letting one bad
    // object fail the whole category (this was the "reading 'total'" bug).
    const usable: RawPlaylist[] = [];
    for (const p of all) {
      if (p && typeof p.id === "string") {
        usable.push(p);
      } else {
        warnings.push("Skipped 1 playlist entry with missing id (malformed Spotify response).");
        backup.completeness.playlists = "partial";
      }
    }
    const owned = usable.filter((p) => isOwnedOrCollaborative(p, me.id));
    const followedOnly = usable.filter((p) => !isOwnedOrCollaborative(p, me.id));
    for (const p of followedOnly) {
      try {
        backup.followedPlaylistsMeta.push({
          id: p.id,
          uri: p.uri,
          name: p.name,
          description: p.description,
          public: p.public,
          collaborative: p.collaborative === true,
          owner: playlistOwner(p),
          snapshotId: p.snapshot_id ?? null,
          trackCount: playlistTrackCount(p),
          spotifyUrl: p.external_urls?.spotify ?? null,
          access: "metadata-only",
          note: "Spotify does not allow reading items of playlists you do not own or collaborate on. Re-follow by URI on restore.",
        });
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") throw e;
        fail(`Followed playlist "${p.name ?? p.id}"`, e);
        backup.completeness.playlists = "partial";
      }
    }
    if (followedOnly.length > 0) {
      warnings.push(
        `${followedOnly.length} followed playlist(s) are metadata-only: Spotify prevents reading their items unless you own or collaborate on them.`,
      );
    }
    let idx = 0;
    for (const p of owned) {
      check(signal);
      idx++;
      onProgress({
        stage: `Backing up playlist ${idx}/${owned.length}: ${p.name}`,
        done: idx,
        total: owned.length,
        warnings: [...warnings],
      });
      try {
        const rawItems = await fetchPlaylistItems(p.id, signal, pages);
        const items: PlaylistItem[] = rawItems.map((it, pos): PlaylistItem => {
          const t = it.item ?? it.track;
          if (!t) {
            return {
              position: pos,
              uri: null,
              id: null,
              kind: "unknown",
              name: null,
              artists: [],
              albumName: null,
              durationMs: null,
              explicit: null,
              isrc: null,
              spotifyUrl: null,
              addedAt: it.added_at,
              addedBy: it.added_by?.id ?? null,
              unavailable: true,
              isLocal: false,
            };
          }
          const isLocal = !!t.is_local || (t.uri?.startsWith("spotify:local:") ?? false);
          const kind: PlaylistItem["kind"] = isLocal ? "local" : t.type === "episode" || (t as { episode?: boolean }).episode ? "episode" : "track";
          return {
            position: pos,
            uri: t.uri ?? null,
            id: t.id,
            kind,
            name: t.name ?? null,
            artists: (t.artists ?? []).map((a) => ({ id: a.id ?? null, name: a.name, uri: a.uri ?? null })),
            albumName: t.album?.name ?? null,
            durationMs: t.duration_ms ?? null,
            explicit: t.explicit ?? null,
            isrc: t.external_ids?.isrc ?? null,
            spotifyUrl: t.external_urls?.spotify ?? null,
            addedAt: it.added_at,
            addedBy: it.added_by?.id ?? null,
            unavailable: !t.uri || kind !== "track",
            isLocal,
          };
        });
        const bp: BackupPlaylist = {
          id: p.id,
          uri: p.uri,
          name: p.name,
          description: p.description,
          public: p.public,
          collaborative: p.collaborative === true,
          owner: playlistOwner(p),
          snapshotId: p.snapshot_id ?? null,
          trackCount: playlistTrackCount(p),
          spotifyUrl: p.external_urls?.spotify ?? null,
          items,
          itemsTruncated: items.length !== playlistTrackCount(p),
        };
        backup.playlists.push(bp);
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") throw e;
        if ((e as { status?: number })?.status === 403) {
          warnings.push(
            `Playlist "${p.name}" items unreadable (403, owner: ${playlistOwner(p).id}): Spotify only returns items for playlists the connected account (${me.id}) owns or collaborates on.`,
          );
        } else {
          fail(`Playlist "${p.name}"`, e);
        }
        backup.playlists.push({
          id: p.id,
          uri: p.uri,
          name: p.name,
          description: p.description,
          public: p.public,
          collaborative: p.collaborative === true,
          owner: playlistOwner(p),
          snapshotId: p.snapshot_id ?? null,
          trackCount: playlistTrackCount(p),
          spotifyUrl: p.external_urls?.spotify ?? null,
          items: [],
          itemsTruncated: true,
        });
        backup.completeness.playlists = "partial";
      }
    }
  } catch (e) {
    fail("Playlists", e);
    backup.completeness.playlists = "partial";
  }

  backup.warnings = warnings;
  backup.exportedAt = new Date().toISOString();
  backup.counts = {
    likedSongs: backup.likedSongs.length,
    savedAlbums: backup.savedAlbums.length,
    followedArtists: backup.followedArtists.length,
    ownedPlaylists: backup.playlists.length,
    followedPlaylistsMeta: backup.followedPlaylistsMeta.length,
    playlistItems: backup.playlists.reduce((n, p) => n + p.items.length, 0),
  };
  onProgress({ stage: "Backup complete", done: 1, total: 1, warnings: [...warnings] });
  return backup;
}
