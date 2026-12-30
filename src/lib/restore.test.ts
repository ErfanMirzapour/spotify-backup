import { describe, expect, it } from "vitest";
import { emptyBackup } from "./backupTypes";
import { eligiblePlaylistUris, resolveRestoreName, restoreBackup, reportToCsv } from "./restore";
import { apiFetch, apiJson, fetchAllPages, type ApiOptions } from "./spotifyApi";

const src = { id: "src1", displayName: "Src", country: null, product: null };

function backupWithPlaylist() {
  const b = emptyBackup(src);
  b.likedSongs = [
    { uri: "spotify:track:keep", id: "keep", name: "Keep", artists: [], album: { id: null, name: "A", uri: null, releaseDate: null }, durationMs: 1, explicit: false, isrc: null, spotifyUrl: null, addedAt: "2024-01-01T00:00:00Z" },
    { uri: "spotify:track:have", id: "have", name: "Have", artists: [], album: { id: null, name: "A", uri: null, releaseDate: null }, durationMs: 1, explicit: false, isrc: null, spotifyUrl: null, addedAt: "2024-01-01T00:00:00Z" },
  ];
  b.playlists = [
    {
      id: "pl1", uri: "spotify:playlist:pl1", name: "Mix", description: "orig", public: false, collaborative: false,
      owner: { id: "src1", displayName: null }, snapshotId: "s", trackCount: 4, spotifyUrl: null,
      itemsTruncated: false,
      items: [
        { position: 0, uri: "spotify:track:a", id: "a", kind: "track", name: "A", artists: [], albumName: null, durationMs: null, explicit: null, isrc: null, spotifyUrl: null, addedAt: null, addedBy: null, unavailable: false, isLocal: false },
        { position: 1, uri: "spotify:track:a", id: "a", kind: "track", name: "A", artists: [], albumName: null, durationMs: null, explicit: null, isrc: null, spotifyUrl: null, addedAt: null, addedBy: null, unavailable: false, isLocal: false },
        { position: 2, uri: "spotify:local:x", id: null, kind: "local", name: "Local", artists: [], albumName: null, durationMs: null, explicit: null, isrc: null, spotifyUrl: null, addedAt: null, addedBy: null, unavailable: true, isLocal: true },
        { position: 3, uri: null, id: null, kind: "unknown", name: null, artists: [], albumName: null, durationMs: null, explicit: null, isrc: null, spotifyUrl: null, addedAt: null, addedBy: null, unavailable: true, isLocal: false },
      ],
    },
  ];
  return b;
}

/** Decode the `uris` query param of /me/library* calls into plain URIs. */
function savedUris(path: string): string[] {
  const qs = path.split("uris=")[1] ?? "";
  return decodeURIComponent(qs).split(",").filter(Boolean);
}

describe("restore helpers", () => {
  it("resolves name conflicts with dated suffix", () => {
    expect(resolveRestoreName("Mix", new Set(["Other"]), "2026-01-02")).toBe("Mix");
    expect(resolveRestoreName("Mix", new Set(["Mix"]), "2026-01-02")).toBe("Mix (restored 2026-01-02)");
    expect(resolveRestoreName("Mix", new Set(["Mix", "Mix (restored 2026-01-02)"]), "2026-01-02")).toBe(
      "Mix (restored 2026-01-02) 2",
    );
  });

  it("keeps duplicates + order, skips local/unavailable", () => {
    const b = backupWithPlaylist();
    const { uris, skipped } = eligiblePlaylistUris(b, "pl1");
    expect(uris).toEqual(["spotify:track:a", "spotify:track:a"]);
    expect(skipped).toHaveLength(2);
  });
});

describe("restoreBackup (Feb 2026 endpoints)", () => {
  it("skips saved tracks, batches playlist adds at 100, marks marker-named existing playlists", async () => {
    const b = backupWithPlaylist();
    // 250-track playlist to verify 100-sized batches
    b.playlists[0].items = Array.from({ length: 250 }, (_, i) => ({
      position: i, uri: `spotify:track:t${i}`, id: `t${i}`, kind: "track" as const, name: `T${i}`,
      artists: [], albumName: null, durationMs: null, explicit: null, isrc: null, spotifyUrl: null,
      addedAt: null, addedBy: null, unavailable: false, isLocal: false,
    }));
    const postedBatches: string[][] = [];
    const savedBatches: string[][] = [];
    const api = {
      apiJson: (async (path: string, opts?: { method?: string }) => {
        if (path === "/me") return { id: "dest1" };
        if (path.startsWith("/me/library/contains?")) {
          // keep -> missing, have -> already saved
          return savedUris(path).map((u) => u.endsWith(":have"));
        }
        if (path === "/me/playlists" && opts?.method === "POST") return { id: "newpl1" };
        throw new Error(`unexpected ${path} ${opts?.method}`);
      }) as unknown as typeof apiJson,
      apiFetch: (async (path: string, opts?: { method?: string; body?: unknown }) => {
        if (path.startsWith("/me/library?uris=")) {
          savedBatches.push(savedUris(path));
          return new Response(null, { status: 200 });
        }
        if (path === "/playlists/newpl1/items") {
          expect(opts?.method).toBe("POST");
          if (!opts) throw new Error("Missing add options");
          postedBatches.push((opts.body as { uris: string[] }).uris);
          return new Response(null, { status: 201 });
        }
        if (path === "/playlists/newpl1" && opts?.method === "PUT") return new Response(null, { status: 200 });
        throw new Error(`unexpected fetch ${path}`);
      }) as unknown as typeof apiFetch,
      fetchAllPages: (async () => [
        { id: "old", name: "Other", description: "Restored from backup · original id pl9" },
      ]) as unknown as typeof fetchAllPages,
    };
    const report = await restoreBackup(b, { likedSongs: true, savedAlbums: false, followedArtists: false, playlists: true, followedPlaylists: false }, undefined, () => {}, api);
    expect(report.restored.likedSongs).toBe(1);
    expect(savedBatches).toEqual([["spotify:track:keep"]]);
    expect(report.restored.playlistsCreated).toBe(1);
    expect(postedBatches.map((x) => x.length)).toEqual([100, 100, 50]);
    expect(report.restored.playlistTracksAdded).toBe(250);
    expect(report.skipped.some((s) => s.reason.includes("Already in library"))).toBe(true);
  });

  it("batches /me/library calls at 40 URIs", async () => {
    const b = emptyBackup(src);
    b.likedSongs = Array.from({ length: 85 }, (_, i) => ({
      uri: `spotify:track:s${i}`, id: `s${i}`, name: `S${i}`, artists: [],
      album: { id: null, name: "A", uri: null, releaseDate: null }, durationMs: 1, explicit: false,
      isrc: null, spotifyUrl: null, addedAt: "2024-01-01T00:00:00Z",
    }));
    const containsSizes: number[] = [];
    const saveSizes: number[] = [];
    const api = {
      apiJson: (async (path: string) => {
        if (path === "/me") return { id: "d" };
        if (path.startsWith("/me/library/contains?")) {
          containsSizes.push(savedUris(path).length);
          return savedUris(path).map(() => false);
        }
        throw new Error(`unexpected ${path}`);
      }) as unknown as typeof apiJson,
      apiFetch: (async (path: string) => {
        if (path.startsWith("/me/library?uris=")) {
          saveSizes.push(savedUris(path).length);
          return new Response(null, { status: 200 });
        }
        throw new Error(`unexpected fetch ${path}`);
      }) as unknown as typeof apiFetch,
      fetchAllPages: (async () => []) as unknown as typeof fetchAllPages,
    };
    const report = await restoreBackup(b, { likedSongs: true, savedAlbums: false, followedArtists: false, playlists: false, followedPlaylists: false }, undefined, () => {}, api);
    expect(containsSizes).toEqual([40, 40, 5]);
    expect(saveSizes).toEqual([40, 40, 5]);
    expect(report.restored.likedSongs).toBe(85);
  });

  it("skips playlists already restored via description marker", async () => {
    const b = backupWithPlaylist();
    const api = {
      apiJson: (async (path: string) => {
        if (path === "/me") return { id: "dest1" };
        if (path === "/playlists/x") return { owner: { id: "dest1" }, snapshot_id: "s" };
        if (path.startsWith("/playlists/x/items?")) return {
          items: [{ item: { uri: "spotify:track:a" } }, { item: { uri: "spotify:track:a" } }],
          total: 2, offset: 0, next: null,
        };
        throw new Error(`unexpected ${path}`);
      }) as unknown as typeof apiJson,
      apiFetch: (async () => new Response(null, { status: 200 })) as unknown as typeof apiFetch,
      fetchAllPages: (async () => [
        { id: "x", name: "Mix", description: "Restored from backup · original id pl1", owner: { id: "dest1" } },
      ]) as unknown as typeof fetchAllPages,
    };
    const report = await restoreBackup(b, { likedSongs: false, savedAlbums: false, followedArtists: false, playlists: true, followedPlaylists: false }, undefined, () => {}, api);
    expect(report.restored.playlistsCreated).toBe(0);
    expect(report.restored.playlistsSkippedExisting).toBe(1);
  });

  it("records artist 403s in the report instead of failing", async () => {
    const b = emptyBackup(src);
    b.followedArtists = [{ id: "ar1", uri: "spotify:artist:ar1", name: "A", genres: [], followers: null, spotifyUrl: null }];
    const api = {
      apiJson: (async (path: string) => {
        if (path === "/me") return { id: "d" };
        if (path.includes("/me/library/contains")) return [false];
        throw new Error(path);
      }) as unknown as typeof apiJson,
      apiFetch: (async () => new Response("forbidden", { status: 403 })) as unknown as typeof apiFetch,
      fetchAllPages: (async () => []) as unknown as typeof fetchAllPages,
    };
    const report = await restoreBackup(b, { likedSongs: false, savedAlbums: false, followedArtists: true, playlists: false, followedPlaylists: false }, undefined, () => {}, api);
    expect(report.restored.followedArtists).toBe(0);
    expect(report.skipped[0].reason).toMatch(/manually/);
  });

  it("isolates re-follow failures to single playlists", async () => {
    const b = emptyBackup(src);
    b.followedPlaylistsMeta = ["p1", "p2"].map((id) => ({
      id, uri: `spotify:playlist:${id}`, name: `P${id}`, description: null, public: false,
      collaborative: false, owner: { id: "x", displayName: null }, snapshotId: null,
      trackCount: 10, spotifyUrl: null, access: "metadata-only" as const, note: "n",
    }));
    const api = {
      apiJson: (async (path: string) => {
        if (path === "/me") return { id: "d" };
        throw new Error(path);
      }) as unknown as typeof apiJson,
      apiFetch: (async (path: string) => {
        const uris = savedUris(path);
        // batch call fails; single retry of p1 succeeds, p2 keeps failing
        if (uris.length > 1) return new Response("err", { status: 500 });
        if (uris[0].endsWith(":p2")) return new Response("err", { status: 500 });
        return new Response(null, { status: 200 });
      }) as unknown as typeof apiFetch,
      fetchAllPages: (async () => []) as unknown as typeof fetchAllPages,
    };
    const report = await restoreBackup(b, { likedSongs: false, savedAlbums: false, followedArtists: false, playlists: false, followedPlaylists: true }, undefined, () => {}, api);
    expect(report.restored.followedPlaylistsRefollowed).toBe(1);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0].name).toBe("Pp2");
  });

  it("serialises the report to CSV", () => {
    const csv = reportToCsv({
      startedAt: "a", finishedAt: "b", targetUserId: "u",
      restored: { likedSongs: 0, savedAlbums: 0, followedArtists: 0, playlistsCreated: 0, playlistsSkippedExisting: 0, playlistTracksAdded: 0, followedPlaylistsRefollowed: 0 },
      skipped: [{ category: "artist", uri: "u", name: 'A "quoted"', reason: "r" }],
      notes: [],
    });
    expect(csv).toContain('"A ""quoted"""');
  });
});


describe("playlist recovery", () => {
  const selection = { likedSongs: false, savedAlbums: false, followedArtists: false, playlists: true, followedPlaylists: false };
  function archive() {
    const b = backupWithPlaylist();
    const template = b.playlists[0].items[0];
    b.playlists[0].items = Array.from({ length: 250 }, (_, i) => ({
      ...template, position: i, uri: `spotify:track:t${i === 100 ? 99 : i}`,
    }));
    b.playlists[0].trackCount = 250;
    return b;
  }

  function fixture({ failAt = 0, applyBeforeFailure = false, legacy = false, initial = [] as string[],
    readFails = false, markerFails = false, changedSnapshot = false, previousPending = false, relink = false } = {}) {
    const b = archive();
    const expected = eligiblePlaylistUris(b, "pl1").uris;
    const tracks = [...initial];
    let description = previousPending ? "Restoring from backup · original id pl1" :
      legacy ? "Restored from backup · original id pl1 · Restored 2026-01-02" : "";
    let creates = 0;
    let writes = 0;
    let reads = 0;
    let batchCalls = 0;
    let metadataReads = 0;
    let failure = failAt;
    let failMarker = markerFails;
    const posts: string[][] = [];
    const writeRetries: (number | undefined)[] = [];
    const api = {
      apiJson: (async (path: string, opts?: ApiOptions) => {
        if (path === "/me") return { id: "dest1" };
        if (path === "/me/playlists" && opts?.method === "POST") {
          creates++;
          writeRetries.push(opts.maxRetries);
          description = (opts.body as { description: string }).description;
          return { id: "dst" };
        }
        if (path === "/playlists/dst") {
          metadataReads++;
          return { owner: { id: "dest1" }, snapshot_id: changedSnapshot ? String(metadataReads) : String(tracks.length) };
        }
        if (path.startsWith("/playlists/dst/items?")) {
          reads++;
          if (readFails) throw new Error("forbidden");
          const offset = Number(new URLSearchParams(path.split("?")[1]).get("offset") ?? 0);
          const items = tracks.slice(offset, offset + 50).map(uri => ({
            item: relink ? { uri: "spotify:track:marketReplacement", linked_from: { uri }, type: "track" }
              : { uri, type: "track" },
          }));
          return { items, offset, total: tracks.length,
            next: offset + items.length < tracks.length ? `https://api.spotify.com/v1/playlists/dst/items?limit=50&offset=${offset + 50}` : null };
        }
        throw new Error(path);
      }) as unknown as typeof apiJson,
      apiFetch: (async (path: string, opts?: ApiOptions) => {
        if (path === "/playlists/dst/items") {
          if (!opts) throw new Error("Missing add options");
          writeRetries.push(opts.maxRetries);
          const uris = (opts.body as { uris: string[] }).uris;
          posts.push(uris);
          batchCalls++;
          if (batchCalls === failure) {
            failure = 0;
            if (applyBeforeFailure) {
              tracks.push(...uris);
              throw new Error("response lost");
            }
            return new Response(null, { status: 500 });
          }
          tracks.push(...uris);
          return new Response(null, { status: 201 });
        }
        if (path === "/playlists/dst" && opts?.method === "PUT") {
          writes++;
          if (failMarker) {
            failMarker = false;
            return new Response(null, { status: 500 });
          }
          description = (opts.body as { description: string }).description;
          return new Response(null, { status: 200 });
        }
        throw new Error(path);
      }) as unknown as typeof apiFetch,
      fetchAllPages: (async () => description ? [{ id: "dst", name: "Mix", description, owner: { id: "dest1" } }] : []) as unknown as typeof fetchAllPages,
    };
    return {
      expected, tracks, posts, writeRetries, run: () => restoreBackup(b, selection, undefined, () => {}, api),
      get marker() { return description; }, get creates() { return creates; }, get writes() { return writes; }, get reads() { return reads; },
    };
  }

  it("stops after the second batch fails and resumes only the missing suffix, including duplicates", async () => {
    const f = fixture({ failAt: 2 });
    const first = await f.run();
    expect(f.posts.map(x => x.length)).toEqual([100, 100]);
    expect(f.writeRetries).toEqual([0, 0, 0]);
    expect(first.restored.playlistTracksAdded).toBe(100);
    expect(f.tracks).toEqual(f.expected.slice(0, 100));
    expect(f.marker).toContain("Restore pending");
    expect(first.skipped[0].uri).toBe("https://open.spotify.com/playlist/dst");
    const retry = await f.run();
    expect(retry.restored.playlistTracksAdded).toBe(150);
    expect(f.posts.map(x => x.length)).toEqual([100, 100, 100, 50]);
    expect(f.tracks).toEqual(f.expected);
    expect(f.creates).toBe(1);
    expect(f.marker).toContain("Restore complete");
    const third = await f.run();
    expect(third.restored.playlistsSkippedExisting).toBe(1);
    expect(f.posts).toHaveLength(4);
  });

  it("does not duplicate a batch when Spotify applied it but the response was lost", async () => {
    const f = fixture({ failAt: 2, applyBeforeFailure: true });
    await f.run();
    expect(f.tracks).toHaveLength(200);
    const retry = await f.run();
    expect(retry.restored.playlistTracksAdded).toBe(50);
    expect(f.posts.map(x => x.length)).toEqual([100, 100, 50]);
    expect(f.tracks).toEqual(f.expected);
    expect(f.reads).toBe(4);
  });

  it("repairs a legacy marker only when existing tracks are an exact ordered prefix", async () => {
    const f = fixture({ legacy: true, initial: eligiblePlaylistUris(archive(), "pl1").uris.slice(0, 100) });
    await f.run();
    expect(f.tracks).toEqual(f.expected);
    expect(f.creates).toBe(0);
    expect(f.posts.map(x => x.length)).toEqual([100, 50]);
  });

  it("resumes a playlist created by the previous deployed pending marker, including relinked tracks", async () => {
    const f = fixture({ previousPending: true, relink: true, initial: eligiblePlaylistUris(archive(), "pl1").uris.slice(0, 100) });
    await f.run();
    expect(f.tracks).toEqual(f.expected);
    expect(f.creates).toBe(0);
    expect(f.posts.map(x => x.length)).toEqual([100, 50]);
    expect(f.marker).toContain("Restore complete");
    expect(f.marker).toContain("Original: orig");
    expect((await f.run()).restored.playlistsSkippedExisting).toBe(1);
  });

  it("leaves a legacy playlist with a middle gap untouched and reports its destination", async () => {
    const uris = eligiblePlaylistUris(archive(), "pl1").uris;
    const f = fixture({ legacy: true, initial: [...uris.slice(0, 100), ...uris.slice(200)] });
    const report = await f.run();
    expect(f.posts).toHaveLength(0);
    expect(f.writes).toBe(0);
    expect(f.tracks).toHaveLength(150);
    expect(report.skipped[0].reason).toContain("review destination manually");
    expect(report.skipped[0].uri).toBe("https://open.spotify.com/playlist/dst");
  });

  it("does not append when reading the destination fails", async () => {
    const f = fixture({ legacy: true, readFails: true });
    const report = await f.run();
    expect(f.posts).toHaveLength(0);
    expect(f.writes).toBe(0);
    expect(report.skipped[0].reason).toContain("Could not verify");
  });

  it("does not append when the destination changes while reading", async () => {
    const f = fixture({ legacy: true, changedSnapshot: true });
    const report = await f.run();
    expect(f.posts).toHaveLength(0);
    expect(f.writes).toBe(0);
    expect(report.skipped[0].reason).toContain("Could not verify");
  });

  it("retries finalizing the marker without adding tracks again", async () => {
    const f = fixture({ markerFails: true });
    const first = await f.run();
    expect(first.skipped[0].reason).toContain("completion marker not confirmed");
    expect(f.marker).toContain("Restore pending");
    const retry = await f.run();
    expect(retry.restored.playlistTracksAdded).toBe(0);
    expect(f.tracks).toEqual(f.expected);
    expect(f.posts).toHaveLength(3);
    expect(f.marker).toContain("Restore complete");
  });
});
