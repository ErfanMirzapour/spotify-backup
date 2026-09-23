// ZIP archive build + import parsing.
import JSZip from "jszip";
import type { SpotifyBackupV1 } from "./backupTypes";
import { validateBackup } from "./backupTypes";
import { slugify, toCsv } from "./csv";

export interface BuiltArchive {
  blob: Blob;
  filename: string;
  warnings: string[];
}

function dateStamp(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export function artistsCell(names: string[]): string {
  return names.join("; ");
}

export async function buildArchive(backup: SpotifyBackupV1): Promise<BuiltArchive> {
  const zip = new JSZip();
  const stamp = dateStamp(new Date(backup.exportedAt));

  const manifest = {
    schemaVersion: backup.version,
    exporter: backup.exporter,
    sourceAccount: backup.source,
    exportedAt: backup.exportedAt,
    counts: backup.counts,
    completeness: backup.completeness,
    warnings: backup.warnings,
    note: "Metadata only — no audio or artwork. Timestamps are preserved in backup.json; Spotify may assign new save dates on restore.",
  };
  zip.file("manifest.json", JSON.stringify(manifest, null, 2));
  zip.file("backup.json", JSON.stringify(backup, null, 2));

  // CSV reports
  zip.file(
    "liked_songs.csv",
    toCsv(
      ["added_at", "uri", "name", "artists", "album", "duration_ms", "explicit", "isrc", "spotify_url"],
      backup.likedSongs.map((s) => [
        s.addedAt,
        s.uri,
        s.name,
        artistsCell(s.artists.map((a) => a.name)),
        s.album.name,
        s.durationMs,
        s.explicit,
        s.isrc,
        s.spotifyUrl,
      ]),
    ),
  );
  zip.file(
    "albums.csv",
    toCsv(
      ["added_at", "uri", "name", "artists", "total_tracks", "release_date", "spotify_url"],
      backup.savedAlbums.map((a) => [
        a.addedAt,
        a.uri,
        a.name,
        artistsCell(a.artists.map((x) => x.name)),
        a.totalTracks,
        a.releaseDate,
        a.spotifyUrl,
      ]),
    ),
  );
  zip.file(
    "artists.csv",
    toCsv(
      ["uri", "name", "genres", "followers", "spotify_url"],
      backup.followedArtists.map((a) => [a.uri, a.name, a.genres.join("; "), a.followers, a.spotifyUrl]),
    ),
  );
  zip.file(
    "playlists.csv",
    toCsv(
      ["id", "uri", "name", "owner", "public", "collaborative", "tracks", "snapshot_id", "access", "spotify_url"],
      [
        ...backup.playlists.map((p) => [
          p.id,
          p.uri,
          p.name,
          p.owner.id,
          p.public,
          p.collaborative,
          p.trackCount,
          p.snapshotId,
          "full",
          p.spotifyUrl,
        ] as (string | number | boolean | null)[]),
        ...backup.followedPlaylistsMeta.map((p) => [
          p.id,
          p.uri,
          p.name,
          p.owner.id,
          p.public,
          p.collaborative,
          p.trackCount,
          p.snapshotId,
          "metadata-only",
          p.spotifyUrl,
        ] as (string | number | boolean | null)[]),
      ],
    ),
  );
  const itemsFolder = zip.folder("playlist_items");
  backup.playlists.forEach((p, i) => {
    itemsFolder?.file(
      `${slugify(p.name, i)}.csv`,
      toCsv(
        ["position", "added_at", "uri", "kind", "name", "artists", "album", "isrc", "unavailable", "spotify_url"],
        p.items.map((it) => [
          it.position,
          it.addedAt,
          it.uri,
          it.kind,
          it.name,
          artistsCell(it.artists.map((a) => a.name)),
          it.albumName,
          it.isrc,
          it.unavailable,
          it.spotifyUrl,
        ]),
      ),
    );
  });

  zip.file(
    "README.txt",
    [
      "Spotify local backup — metadata only.",
      `Exported ${backup.exportedAt} from account ${backup.source.id}.`,
      "Restore with this same app: Import → preview → restore.",
      "Followed playlists marked metadata-only must be re-followed by URI; Spotify blocks reading their tracks.",
      "No audio, artwork, podcasts, audiobooks, history, or analytics are included.",
    ].join("\n"),
  );

  const blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE" });
  return { blob, filename: `spotify-backup-${stamp}.zip`, warnings: backup.warnings };
}

export interface ParsedArchive {
  backup: SpotifyBackupV1;
  manifest: unknown;
  fileName: string;
}

export async function parseArchive(file: File | Blob, fileName = "archive.zip"): Promise<ParsedArchive> {
  const zip = await JSZip.loadAsync(file);
  const backupFile = zip.file("backup.json");
  if (!backupFile) throw new Error("Archive is missing backup.json — is this a backup made by this app?");
  const manifestFile = zip.file("manifest.json");
  const raw = await backupFile.async("string");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("backup.json is not valid JSON.");
  }
  const v = validateBackup(parsed);
  if (!v.ok) throw new Error(`Archive validation failed: ${v.errors.join("; ")}`);
  const manifest = manifestFile ? JSON.parse(await manifestFile.async("string")) : null;
  return { backup: parsed as SpotifyBackupV1, manifest, fileName };
}
