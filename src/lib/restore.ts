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
import { apiFetch, apiJson, chunk, fetchAllPages, toRelativePath, type Paging } from "./spotifyApi";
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

interface RestoreDestination {
  id: string;
  name: string;
  description?: string | null;
  owner?: { id: string };
}

const PENDING = " · Restore pending";
const COMPLETE = " · Restore complete";

// The November production build used this distinct pending marker.
function previousPendingMarker(originalId: string): string {
  return `Restoring from backup · original id ${originalId}`;
}

function markerState(description: string | null | undefined, originalId: string): "pending" | "complete" | "legacy" | null {
  const previous = previousPendingMarker(originalId);
  if (description === previous || description?.startsWith(previous + " · ")) return "pending";
  const marker = restoreMarker(originalId);
  if (description === marker) return "legacy";
  if (!description?.startsWith(marker + " · ")) return null;
  const state = description.slice(marker.length);
  if (state === PENDING || state.startsWith(PENDING + " · ")) return "pending";
  if (state === COMPLETE || state.startsWith(COMPLETE + " · ")) return "complete";
  return "legacy";
}

/** Fail closed if contents cannot be read in order or changed during pagination. */
async function readDestinationUris(id: string, ownerId: string, signal: AbortSignal | undefined, api: Api): Promise<string[]> {
  const path = `/playlists/${id}`;
  type Metadata = { owner?: { id: string }; snapshot_id?: string };
  type Track = { uri?: string; linked_from?: { uri?: string }; type?: string; is_local?: boolean };
  type Item = { item?: Track | null; track?: Track | null; is_local?: boolean };
  const before = await api.apiJson<Metadata>(path, { signal });
  if (before.owner?.id !== ownerId || !before.snapshot_id) throw new Error("Cannot verify destination ownership or snapshot");
  const uris: string[] = [];
  let next: string | null = path + "/items?limit=50&additional_types=episode";
  let total: number | undefined;
  while (next) {
    const page: Paging<Item> = await api.apiJson<Paging<Item>>(next, { signal });
    if (!Array.isArray(page.items) || !Number.isInteger(page.total) || page.offset !== uris.length ||
        (total !== undefined && total !== page.total)) throw new Error("Incomplete playlist page");
    total = page.total;
    for (const entry of page.items) {
      const track = entry?.item ?? entry?.track;
      const uri = track?.linked_from?.uri ?? track?.uri;
      if (entry?.is_local || track?.is_local || !uri?.startsWith("spotify:track:") ||
          (track?.type && track.type !== "track")) throw new Error("Unsupported or unavailable destination item");
      uris.push(uri);
    }
    if (uris.length > total! || (page.next && !page.items.length)) throw new Error("Invalid playlist pagination");
    next = page.next ? toRelativePath(page.next) : null;
    if (next && !next.startsWith(path + "/items?")) throw new Error("Unexpected playlist page");
  }
  const after = await api.apiJson<Metadata>(path, { signal });
  if (uris.length !== total || before.snapshot_id !== after.snapshot_id || after.owner?.id !== ownerId) {
    throw new Error("Destination changed or could not be read completely");
  }
  return uris;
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
    const existing = await api.fetchAllPages<RestoreDestination>("/me/playlists?limit=50", { signal });
    const existingNames = new Set(existing.map((p) => p.name));
    let pi = 0;
    for (const p of backup.playlists) {
      check();
      pi++;
      onProgress({ stage: `Restoring playlist ${pi}/${backup.playlists.length}: ${p.name}`, done: pi, total: backup.playlists.length });
      const { uris, skipped: trackSkips } = eligiblePlaylistUris(backup, p.id);
      skipped.push(...trackSkips);
      const matches = existing.filter((candidate) => markerState(candidate.description, p.id) !== null);
      const manual = (destination: RestoreDestination, reason: string) => {
        skipped.push({
          category: "playlist",
          playlist: destination.name,
          uri: `https://open.spotify.com/playlist/${destination.id}`,
          name: p.name,
          reason: `${reason} — review destination manually; no further tracks added`,
        });
      };

      let destination: RestoreDestination;
      let offset = 0;
      if (matches.length) {
        destination = matches[0];
        if (matches.length !== 1 || destination.owner?.id !== me.id) {
          for (const match of matches) manual(match, "Ambiguous or unowned restore marker");
          continue;
        }
        const state = markerState(destination.description, p.id);
        if (state === "complete") {
          restored.playlistsSkippedExisting++;
          skipped.push({ category: "playlist", uri: p.uri, name: p.name, reason: "Already restored (complete marker) — skipped" });
          continue;
        }
        try {
          const current = await readDestinationUris(destination.id, me.id, signal, api);
          check();
          if (current.length > uris.length || current.some((uri, index) => uri !== uris[index])) {
            manual(destination, "Existing tracks do not match the ordered backup prefix");
            continue;
          }
          offset = current.length;
          if (offset === uris.length && state === "legacy") {
            restored.playlistsSkippedExisting++;
            skipped.push({ category: "playlist", uri: p.uri, name: p.name, reason: "Already restored (verified ordered contents) — skipped" });
            continue;
          }
          if (offset === uris.length && state === "pending") restored.playlistsSkippedExisting++;
          if (p.itemsTruncated && offset < uris.length) {
            manual(destination, "Backup playlist is incomplete");
            continue;
          }
        } catch (e) {
          check();
          manual(destination, `Could not verify existing tracks: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
      } else {
        const name = resolveRestoreName(p.name, existingNames, stamp);
        const description = `${restoreMarker(p.id)}${PENDING} · Restored ${stamp}${p.description ? ` · Original: ${p.description.slice(0, 200)}` : ""}`.slice(0, 300);
        const created = await api.apiJson<{ id: string }>("/me/playlists", {
          method: "POST",
          body: { name, description, public: false, collaborative: false },
          // A lost response may conceal a successful create. Never blindly repeat it.
          maxRetries: 0,
          signal,
        });
        destination = { id: created.id, name, description, owner: { id: me.id } };
        existing.push(destination);
        existingNames.add(name);
        restored.playlistsCreated++;
      }

      let failed = false;
      for (const batch of chunk(uris.slice(offset), PLAYLIST_ADD_BATCH)) {
        check();
        try {
          const res = await api.apiFetch(`/playlists/${destination.id}/items`, {
            method: "POST", body: { uris: batch }, signal,
            // Appends aren't idempotent. Verify the destination on the next restore instead.
            maxRetries: 0,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          restored.playlistTracksAdded += batch.length;
          offset += batch.length;
        } catch (e) {
          check();
          skipped.push({
            category: "playlist-track-batch", playlist: destination.name,
            uri: `https://open.spotify.com/playlist/${destination.id}`,
            name: `${uris.length - offset} tracks not confirmed`,
            reason: `Add failed (${e instanceof Error ? e.message : String(e)}) — stopped; retry restore to verify and resume`,
          });
          failed = true;
          break;
        }
      }
      if (failed) continue;
      if (p.itemsTruncated) {
        skipped.push({
          category: "playlist", playlist: destination.name, uri: `https://open.spotify.com/playlist/${destination.id}`,
          name: p.name, reason: "Backup playlist is incomplete — completion marker not set",
        });
        continue;
      }

      // Preserve the original description; change only the marker's state.
      const description = destination.description ?? restoreMarker(p.id);
      const marker = restoreMarker(p.id);
      const previous = previousPendingMarker(p.id);
      const priorFormat = description === previous || description.startsWith(previous + " · ");
      const suffix = description.slice(priorFormat ? previous.length : marker.length);
      const detail = priorFormat && !suffix
        ? ` · Restored ${stamp}${p.description ? ` · Original: ${p.description.slice(0, 200)}` : ""}`
        : suffix.startsWith(PENDING) ? suffix.slice(PENDING.length) : suffix;
      const completedDescription = (marker + COMPLETE + detail).slice(0, 300);
      try {
        check();
        const response = await api.apiFetch(`/playlists/${destination.id}`, {
          method: "PUT", body: { description: completedDescription }, signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        destination.description = completedDescription;
      } catch {
        check();
        skipped.push({
          category: "playlist", playlist: destination.name, uri: `https://open.spotify.com/playlist/${destination.id}`,
          name: p.name, reason: "Tracks added but completion marker not confirmed — retry restore to verify",
        });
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
