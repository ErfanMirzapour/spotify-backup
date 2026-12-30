import { describe, expect, it } from "vitest";
import { buildArchive, parseArchive } from "./archive";
import { emptyBackup } from "./backupTypes";

describe("archive end-to-end (mocked backup → zip → import → validated)", () => {
  it("round-trips backup.json losslessly with manifest + CSVs", async () => {
    const b = emptyBackup({ id: "u1", displayName: "U", country: null, product: null });
    b.likedSongs = [
      {
        uri: "spotify:track:t1", id: "t1", name: "=HYPERLINK(evil)", artists: [{ id: null, name: "A", uri: null }],
        album: { id: null, name: "Al", uri: null, releaseDate: null }, durationMs: 1, explicit: true,
        isrc: null, spotifyUrl: "https://open.spotify.com/track/t1", addedAt: "2024-05-01T00:00:00Z",
      },
    ];
    b.playlists = [
      {
        id: "p1", uri: "spotify:playlist:p1", name: "Mix", description: null, public: false, collaborative: false,
        owner: { id: "u1", displayName: null }, snapshotId: "s", trackCount: 1, spotifyUrl: null,
        itemsTruncated: false,
        items: [
          { position: 0, uri: "spotify:track:t1", id: "t1", kind: "track", name: "T1", artists: [], albumName: "Al", durationMs: 1, explicit: false, isrc: null, spotifyUrl: null, addedAt: "2024-05-02T00:00:00Z", addedBy: null, unavailable: false, isLocal: false },
        ],
      },
    ];
    b.counts = { likedSongs: 1, savedAlbums: 0, followedArtists: 0, ownedPlaylists: 1, followedPlaylistsMeta: 0, playlistItems: 1 };

    const { blob, filename } = await buildArchive(b);
    expect(filename).toMatch(/^spotify-backup-\d{4}-\d{2}-\d{2}\.zip$/);

    const file = new File([blob], filename, { type: "application/zip" });
    const parsed = await parseArchive(file, filename);
    expect(parsed.backup.likedSongs[0].name).toBe("=HYPERLINK(evil)");
    expect(parsed.backup.playlists[0].items[0].addedAt).toBe("2024-05-02T00:00:00Z");
    expect((parsed.manifest as { counts: unknown }).counts).toBeDefined();
  });

  it("rejects archives without backup.json or with bad schema", async () => {
    const { default: JSZip } = await import("jszip");
    const bad = await new JSZip().file("manifest.json", "{}").generateAsync({ type: "blob" });
    await expect(parseArchive(new File([bad], "x.zip"))).rejects.toThrow(/missing backup\.json/);

    const wrong = await new JSZip().file("backup.json", JSON.stringify({ version: 99 })).generateAsync({ type: "blob" });
    await expect(parseArchive(new File([wrong], "x.zip"))).rejects.toThrow(/validation failed/);
  });

  it("rejects malformed records before offering a restore", async () => {
    const { default: JSZip } = await import("jszip");
    const backup = emptyBackup({ id: "u1", displayName: null, country: null, product: null });
    const malformed = { ...backup, likedSongs: [null] };
    const blob = await new JSZip().file("backup.json", JSON.stringify(malformed)).generateAsync({ type: "blob" });
    await expect(parseArchive(blob)).rejects.toThrow("backup.json.likedSongs[0] must be an object");
  });
});
