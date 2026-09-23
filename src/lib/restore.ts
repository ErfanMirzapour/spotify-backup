// Additive restore: skip existing, recreate playlists, follow artists/playlists, downloadable report.
//
// Feb 2026 Web API: entity-specific library endpoints (PUT /me/tracks,
// /me/albums, /me/following, /playlists/{id}/followers and their contains
// checks, plus POST /users/{id}/playlists and POST /playlists/{id}/tracks)
// are removed for Development Mode apps. Restores use the generic endpoints:
//   PUT /me/library?uris=… / GET /me/library/contains?uris=… (max 40 URIs,
//   any mix of track/album/artist/playlist URIs)
//   POST /me/playlists
//   POST /playlists/{id}/items { uris }
import { apiFetch, apiJson, chunk, fetchAllPages } from "./spotifyApi";
import type { SpotifyBackupV1 } from "./backupTypes";

export interface RestoreSelection {
  likedSongs: boolean;
  savedAlbums: boolean;
  followedArtists: boolean;
  playlists: boolean;
  followedPlaylists: boolean;
}

export const ALL_SELECTED: RestoreSelection = {
  likedSongs: true,
  savedAlbums: true,
  followedArtists: true,
  playlists: true,
  followedPlaylists: true,
};

export interface RestoreProgress {
  stage: string;
  done: number;
  total: number | null;
}

export interface SkippedItem {
  category: string;
  playlist?: string;
  uri: string | null;
  name: string | null;
  reason: string;
}

export interface RestoreReport {
  startedAt: string;
  finishedAt: string;
  targetUserId: string;
  restored: {
    likedSongs: number;
    savedAlbums: number;
    followedArtists: number;
    playlistsCreated: number;
    playlistsSkippedExisting: number;
    playlistTracksAdded: number;
    followedPlaylistsRefollowed: number;
  };
  skipped: SkippedItem[];
  notes: string[];
}

export function restoreMarker(originalId: string): string {
  return `Restored from backup · original id ${originalId}`;
}

/** Name a restored playlist, avoiding collisions. Pure + unit-tested. */
export function resolveRestoreName(desired: string, existingNames: Set<string>, stamp: string): string {
  if (!existingNames.has(desired)) return desired;
  const fallback = `${desired} (restored ${stamp})`;
  if (!existingNames.has(fallback)) return fallback;
  let n = 2;
  while (existingNames.has(`${fallback} ${n}`)) n++;
  return `${fallback} ${n}`;
}

/** URIs eligible for playlist add calls: track URIs only (no local/episode/unavailable). */
export function eligiblePlaylistUris(backup: SpotifyBackupV1, playlistId: string): { uris: string[]; skipped: SkippedItem[] } {
  const p = backup.playlists.find((x) => x.id === playlistId);
  const skipped: SkippedItem[] = [];
  if (!p) return { uris: [], skipped };
  const uris: string[] = [];
  for (const it of [...p.items].sort((a, b) => a.position - b.position)) {
    if (!it.uri || it.unavailable || it.kind !== "track" || it.isLocal) {
      skipped.push({
        category: "playlist-track",
        playlist: p.name,
        uri: it.uri,
        name: it.name,
        reason: it.isLocal
          ? "Local file — cannot be transferred between accounts"
          : it.kind === "episode"
            ? "Podcast episode — not restored in v1"
            : "Unavailable/deleted/unsupported item",
      });
      continue;
    }
    uris.push(it.uri);
  }
  return { uris, skipped };
}

interface Api {
  apiJson: typeof apiJson;
  apiFetch: typeof apiFetch;
  fetchAllPages: typeof fetchAllPages;
}

const defaultApi: Api = { apiJson, apiFetch, fetchAllPages };

const LIBRARY_BATCH = 40; // /me/library and /me/library/contains accept max 40 URIs
const PLAYLIST_ADD_BATCH = 100;

function urisQuery(uris: string[]): string {
  return uris.map((u) => encodeURIComponent(u)).join(",");
}

/** Check which URIs are already in the library (boolean array, input order). */
async function libraryContains(uris: string[], signal: AbortSignal | undefined, api: Api): Promise<boolean[]> {
  const out: boolean[] = [];
  for (const batch of chunk(uris, LIBRARY_BATCH)) {
    if (batch.length === 0) continue;
    const flags = await api.apiJson<boolean[]>(`/me/library/contains?uris=${urisQuery(batch)}`, { signal });
    out.push(...flags);
  }
  return out;
}

/** Save tracks/albums or follow artists/playlists via the generic library endpoint. */
async function librarySave(uris: string[], label: string, signal: AbortSignal | undefined, api: Api): Promise<void> {
  for (const batch of chunk(uris, LIBRARY_BATCH)) {
    if (batch.length === 0) continue;
    const res = await api.apiFetch(`/me/library?uris=${urisQuery(batch)}`, { method: "PUT", signal });
    if (!res.ok) {
      const err = new Error(`Saving ${label} failed (${res.status})`);
      Object.assign(err, { status: res.status });
      throw err;
    }
  }
}

export async function restoreBackup(
  backup: SpotifyBackupV1,
  selection: RestoreSelection,
  signal: AbortSignal | undefined,
  onProgress: (p: RestoreProgress) => void,
  api: Api = defaultApi,
): Promise<RestoreReport> {
  const startedAt = new Date().toISOString();
  const skipped: SkippedItem[] = [];
  const notes: string[] = [
    "Timestamps preserved in the archive; Spotify assigns new save dates when items are re-saved.",
    "Playlists are recreated as private by default. Duplicates and ordering are preserved.",
  ];
  const check = () => {
    if (signal?.aborted) throw new DOMException("Restore cancelled", "AbortError");
  };

  const me = await api.apiJson<{ id: string }>("/me", { signal });
  const stamp = new Date().toISOString().slice(0, 10);
  const restored = {
    likedSongs: 0,
    savedAlbums: 0,
    followedArtists: 0,
    playlistsCreated: 0,
    playlistsSkippedExisting: 0,
    playlistTracksAdded: 0,
    followedPlaylistsRefollowed: 0,
  };

  // --- Liked songs: skip already-saved, save rest ---
  if (selection.likedSongs && backup.likedSongs.length > 0) {
    const candidates = backup.likedSongs.flatMap((s) => {
      const uri = s.uri || (s.id ? `spotify:track:${s.id}` : null);
      if (!uri) {
        skipped.push({ category: "liked-song", uri: s.uri || null, name: s.name, reason: "Missing Spotify ID/URI (removed track)" });
        return [];
      }
      return [{ uri, name: s.name }];
    });
    const uris = candidates.map((c) => c.uri);
    const flags: boolean[] = [];
    for (const [i, batch] of chunk(uris, LIBRARY_BATCH).entries()) {
      check();
      onProgress({ stage: `Checking liked songs batch ${i + 1}`, done: i, total: Math.ceil(uris.length / LIBRARY_BATCH) });
      flags.push(...(await libraryContains(batch, signal, api)));
    }
    const already = new Set(uris.filter((_, k) => flags[k]));
    const missing = uris.filter((_, k) => !flags[k]);
    for (const c of candidates.filter((c) => already.has(c.uri))) {
      skipped.push({ category: "liked-song", uri: c.uri, name: c.name, reason: "Already in library — skipped" });
    }
    for (const [i, batch] of chunk(missing, LIBRARY_BATCH).entries()) {
      check();
      onProgress({ stage: `Saving liked songs batch ${i + 1}`, done: i, total: Math.ceil(missing.length / LIBRARY_BATCH) });
      await librarySave(batch, "liked songs", signal, api);
      restored.likedSongs += batch.length;
    }
  }

  // --- Saved albums ---
  if (selection.savedAlbums && backup.savedAlbums.length > 0) {
    const candidates = backup.savedAlbums.map((a) => ({ uri: a.uri || `spotify:album:${a.id}`, name: a.name }));
    const uris = candidates.map((c) => c.uri);
    const flags: boolean[] = [];
    for (const batch of chunk(uris, LIBRARY_BATCH)) {
      check();
      flags.push(...(await libraryContains(batch, signal, api)));
    }
    const already = new Set(uris.filter((_, k) => flags[k]));
    const missing = uris.filter((_, k) => !flags[k]);
    for (const c of candidates.filter((c) => already.has(c.uri))) {
      skipped.push({ category: "album", uri: c.uri, name: c.name, reason: "Already in library — skipped" });
    }
    for (const batch of chunk(missing, LIBRARY_BATCH)) {
      check();
      await librarySave(batch, "albums", signal, api);
      restored.savedAlbums += batch.length;
    }
  }

  // --- Followed artists (artist URIs are first-class in /me/library) ---
  if (selection.followedArtists && backup.followedArtists.length > 0) {
    const candidates = backup.followedArtists.map((a) => ({ uri: a.uri || `spotify:artist:${a.id}`, name: a.name }));
    const uris = candidates.map((c) => c.uri);
    let already: boolean[] = [];
    for (const batch of chunk(uris, LIBRARY_BATCH)) {
      check();
      try {
        already.push(...(await libraryContains(batch, signal, api)));
      } catch {
        already.push(...batch.map(() => false));
      }
    }
    const missing = uris.filter((_, k) => !already[k]);
    candidates.forEach((c, k) => {
      if (already[k]) {
        skipped.push({ category: "artist", uri: c.uri, name: c.name, reason: "Already followed — skipped" });
      }
    });
    for (const [i, batch] of chunk(missing, LIBRARY_BATCH).entries()) {
      check();
      onProgress({ stage: `Following artists batch ${i + 1}`, done: i, total: Math.ceil(missing.length / LIBRARY_BATCH) });
      try {
        await librarySave(batch, "artists", signal, api);
        restored.followedArtists += batch.length;
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") throw e;
        if ((e as { status?: number })?.status === 403) {
          batch.forEach((uri) => {
            const a = candidates.find((x) => x.uri === uri);
            skipped.push({
              category: "artist",
              uri,
              name: a?.name ?? uri,
              reason: "Artist follow blocked (403) — re-follow manually from the artist page",
            });
          });
          notes.push("Some artist follows were blocked (403). Use the artists.csv links to follow them manually.");
          continue;
        }
        batch.forEach((uri) => {
          const a = candidates.find((x) => x.uri === uri);
          skipped.push({ category: "artist", uri, name: a?.name ?? uri, reason: `Follow failed: ${e instanceof Error ? e.message : String(e)}` });
        });
      }
    }
  }

  // --- Playlists: detect already-restored, recreate, add in batches of 100 ---
  if (selection.playlists && backup.playlists.length > 0) {
    onProgress({ stage: "Listing your playlists to detect prior restores", done: 0, total: 1 });
    const existing = await api.fetchAllPages<{ id: string; name: string; description?: string | null }>(
      "/me/playlists?limit=50",
      { signal },
    );
    const existingNames = new Set(existing.map((p) => p.name));
    const alreadyRestoredIds = new Set(
      existing.flatMap((p) => {
        const m = (p.description ?? "").match(/original id (\S+)/);
        return m ? [m[1]] : [];
      }),
    );
    let pi = 0;
    for (const p of backup.playlists) {
      check();
      pi++;
      onProgress({ stage: `Restoring playlist ${pi}/${backup.playlists.length}: ${p.name}`, done: pi, total: backup.playlists.length });
      if (alreadyRestoredIds.has(p.id)) {
        restored.playlistsSkippedExisting += 1;
        skipped.push({ category: "playlist", uri: p.uri, name: p.name, reason: "Already restored (marker found) — skipped" });
        continue;
      }
      const name = resolveRestoreName(p.name, existingNames, stamp);
      const created = await api.apiJson<{ id: string }>(`/me/playlists`, {
        method: "POST",
        body: {
          name,
          description: `${restoreMarker(p.id)} · Restored ${stamp}${p.description ? ` · Original: ${p.description.slice(0, 200)}` : ""}`.slice(0, 300),
          public: false,
          collaborative: false,
        },
        signal,
      });
      existingNames.add(name);
      restored.playlistsCreated += 1;
      const { uris, skipped: trackSkips } = eligiblePlaylistUris(backup, p.id);
      skipped.push(...trackSkips);
      for (const batch of chunk(uris, PLAYLIST_ADD_BATCH)) {
        check();
        const res = await api.apiFetch(`/playlists/${created.id}/items`, { method: "POST", body: { uris: batch }, signal });
        if (!res.ok) {
          skipped.push({ category: "playlist-track-batch", playlist: name, uri: null, name: `${batch.length} tracks`, reason: `Add batch failed (${res.status}) — retry this playlist manually` });
          continue;
        }
        restored.playlistTracksAdded += batch.length;
      }
    }
  }

  // --- Re-follow followed playlists by URI (batched; isolate failures) ---
  if (selection.followedPlaylists && backup.followedPlaylistsMeta.length > 0) {
    const total = backup.followedPlaylistsMeta.length;
    let done = 0;
    for (const batch of chunk(backup.followedPlaylistsMeta, LIBRARY_BATCH)) {
      check();
      onProgress({ stage: `Re-following playlists ${done + 1}–${done + batch.length} of ${total}`, done, total });
      try {
        await librarySave(batch.map((p) => p.uri), "followed playlists", signal, api);
        restored.followedPlaylistsRefollowed += batch.length;
      } catch {
        if (signal?.aborted) throw new DOMException("Restore cancelled", "AbortError");
        // Isolate the failing playlist(s) with one-at-a-time retries.
        for (const p of batch) {
          check();
          try {
            await librarySave([p.uri], "followed playlists", signal, api);
            restored.followedPlaylistsRefollowed += 1;
          } catch {
            if (signal?.aborted) throw new DOMException("Restore cancelled", "AbortError");
            skipped.push({ category: "followed-playlist", uri: p.uri, name: p.name, reason: "Re-follow failed — open the Spotify link and follow manually" });
          }
          done += 1;
          onProgress({ stage: `Re-following playlists (${done}/${total})`, done, total });
        }
        continue;
      }
      done += batch.length;
      onProgress({ stage: `Re-following playlists (${done}/${total})`, done, total });
    }
  }

  return { startedAt, finishedAt: new Date().toISOString(), targetUserId: me.id, restored, skipped, notes };
}

export function reportToCsv(report: RestoreReport): string {
  const lines = ["category,playlist,uri,name,reason"];
  const q = (v: string | null | undefined) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  for (const s of report.skipped) lines.push([s.category, q(s.playlist), q(s.uri), q(s.name), q(s.reason)].join(","));
  return "﻿" + lines.join("\r\n") + "\r\n";
}
