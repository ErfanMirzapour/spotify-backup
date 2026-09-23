import { describe, expect, it, vi } from "vitest";
import { fetchBackup } from "./backup";
import { apiJson, fetchAllFollowedArtists, fetchAllPages } from "./spotifyApi";

const track = (id: string, name = `Song ${id}`) => ({
  id,
  uri: `spotify:track:${id}`,
  name,
  artists: [{ id: "art1", name: "Artist", uri: "spotify:artist:art1" }],
  album: { id: "alb1", name: "Album", uri: "spotify:album:alb1", release_date: "2020-01-01" },
  duration_ms: 200000,
  explicit: false,
  external_ids: { isrc: "US-ABC" },
  external_urls: { spotify: `https://open.spotify.com/track/${id}` },
  type: "track",
});

function mockApi(scenario: {
  playlists: unknown[];
  playlistItems?: Record<string, unknown[]>;
  failAlbums?: boolean;
  expiredFirst?: boolean;
}) {
  const apiJsonMock = vi.fn(async (path: string) => {
    if (path === "/me") return { id: "me1", display_name: "Me", country: "US", product: "premium" };
    if (path.startsWith("/playlists/") && path.includes("/tracks")) {
      const id = path.split("/")[2];
      const items = scenario.playlistItems?.[id] ?? [];
      return { items, next: null };
    }
    if (path.startsWith("/users/")) return { id: "newpl" };
    throw new Error(`unexpected apiJson path ${path}`);
  });
  const fetchAllPagesMock = vi.fn(async (path: string) => {
    if (path.startsWith("/me/tracks")) {
      return [
        { added_at: "2024-01-01T00:00:00Z", track: track("t1") },
        { added_at: "2024-01-02T00:00:00Z", track: track("t1", "Song t1 again") }, // duplicate
        { added_at: "2024-01-03T00:00:00Z", track: null }, // removed track
      ];
    }
    if (path.startsWith("/me/albums")) {
      if (scenario.failAlbums) throw new Error("albums exploded (500)");
      return [{ added_at: "2024-01-01T00:00:00Z", album: { id: "al1", uri: "spotify:album:al1", name: "A", artists: [], total_tracks: 10, external_urls: {} } }];
    }
    if (path.startsWith("/me/playlists")) return scenario.playlists;
    if (path.startsWith("/playlists/")) {
      const id = path.split("/")[2];
      return scenario.playlistItems?.[id] ?? [];
    }
    throw new Error(`unexpected pages path ${path}`);
  });
  const followedMock = vi.fn(async () => [{ id: "ar1", uri: "spotify:artist:ar1", name: "A", genres: [], followers: { total: 5 }, external_urls: {} }]);
  return {
    apiJson: apiJsonMock as unknown as typeof apiJson,
    fetchAllPages: fetchAllPagesMock as unknown as typeof fetchAllPages,
    fetchAllFollowedArtists: followedMock as unknown as typeof fetchAllFollowedArtists,
  };
}

describe("fetchBackup", () => {
  it("backs up duplicates, removed tracks, collaborative + followed-metadata playlists", async () => {
    const api = mockApi({
      playlists: [
        { id: "own1", uri: "spotify:playlist:own1", name: "Mine", description: "", public: false, collaborative: false, owner: { id: "me1" }, snapshot_id: "s1", items: { total: 2 }, external_urls: {} },
        { id: "col1", uri: "spotify:playlist:col1", name: "Collab", description: "", public: false, collaborative: true, owner: { id: "other" }, snapshot_id: "s2", tracks: { total: 1 }, external_urls: {} },
        { id: "fol1", uri: "spotify:playlist:fol1", name: "Followed", description: "", public: true, collaborative: false, owner: { id: "other" }, snapshot_id: "s3", tracks: { total: 99 }, external_urls: {} },
      ],
      playlistItems: {
        own1: [
          { added_at: "2024-02-01T00:00:00Z", added_by: { id: "me1" }, item: track("t1") },
          { added_at: "2024-02-02T00:00:00Z", added_by: { id: "me1" }, track: { ...track("loc1"), uri: "spotify:local:a:b:c:120", is_local: true } },
        ],
        col1: [{ added_at: "2024-02-03T00:00:00Z", item: null }],
      },
    });
    const backup = await fetchBackup(undefined, () => {}, api);
    expect(backup.likedSongs).toHaveLength(3); // duplicates + removed preserved
    expect(backup.playlists.map((p) => p.id).sort()).toEqual(["col1", "own1"]);
    expect(backup.followedPlaylistsMeta.map((p) => p.id)).toEqual(["fol1"]);
    expect(backup.followedPlaylistsMeta[0].access).toBe("metadata-only");
    const own = backup.playlists.find((p) => p.id === "own1")!;
    expect(own.items[1].isLocal).toBe(true);
    expect(own.items[1].unavailable).toBe(true);
    expect(backup.warnings.some((w) => w.includes("metadata-only"))).toBe(true);
    expect(backup.counts.playlistItems).toBe(3);
  });

  it("produces a partial archive with warnings when a category fails", async () => {
    const api = mockApi({ playlists: [], failAlbums: true });
    const backup = await fetchBackup(undefined, () => {}, api);
    expect(backup.completeness.savedAlbums).toBe("partial");
    expect(backup.savedAlbums).toEqual([]);
    expect(backup.warnings.some((w) => w.startsWith("Saved albums"))).toBe(true);
    // Other categories still complete
    expect(backup.likedSongs.length).toBeGreaterThan(0);
  });

  it("supports cancellation", async () => {
    const api = mockApi({ playlists: [] });
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(fetchBackup(ctrl.signal, () => {}, api)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("handles empty accounts", async () => {
    const api = {
      apiJson: (async (p: string) => {
        if (p === "/me") return { id: "ghost", display_name: null };
        throw new Error("nope");
      }) as unknown as typeof apiJson,
      fetchAllPages: (async () => []) as unknown as typeof fetchAllPages,
      fetchAllFollowedArtists: (async () => []) as unknown as typeof fetchAllFollowedArtists,
    };
    const backup = await fetchBackup(undefined, () => {}, api);
    expect(backup.counts.likedSongs).toBe(0);
    expect(backup.playlists).toEqual([]);
  });

  it("regression: a playlist missing `tracks` must not wipe the whole category", async () => {
    // Real-world shape that caused "Playlists incomplete: Cannot read
    // properties of undefined (reading 'total')" with empty playlists arrays.
    const api = mockApi({
      playlists: [
        { id: "own1", uri: "spotify:playlist:own1", name: "Mine", description: "", public: false, collaborative: false, owner: { id: "me1" }, snapshot_id: "s1", items: { total: 1 }, external_urls: {} },
        // followed playlist with NO tracks object at all
        { id: "weird1", uri: "spotify:playlist:weird1", name: "Weird", description: "", public: true, collaborative: false, owner: { id: "other" }, snapshot_id: "s9", external_urls: {} },
        // followed playlist with NO owner either
        { id: "weird2", uri: "spotify:playlist:weird2", name: "Weirder", description: "", public: true, collaborative: false, snapshot_id: "s8", external_urls: {} },
        null, // malformed entry
      ],
      playlistItems: {
        own1: [{ added_at: "2024-02-01T00:00:00Z", added_by: { id: "me1" }, track: track("t1") }],
      },
    });
    const backup = await fetchBackup(undefined, () => {}, api);
    // The good owned playlist still backs up with its items…
    expect(backup.playlists.map((p) => p.id)).toEqual(["own1"]);
    expect(backup.playlists[0].items).toHaveLength(1);
    // …the track-less followed playlists degrade to metadata with count 0…
    expect(backup.followedPlaylistsMeta.map((p) => p.id).sort()).toEqual(["weird1", "weird2"]);
    expect(backup.followedPlaylistsMeta.find((p) => p.id === "weird1")?.trackCount).toBe(0);
    // …and the null entry is reported, not fatal.
    expect(backup.warnings.some((w) => w.includes("missing id"))).toBe(true);
    expect(backup.completeness.playlists).toBe("partial");
    expect(backup.warnings.some((w) => w.startsWith("Playlists incomplete"))).toBe(false);
  });

  it("fetches playlist items from the Feb 2026 /items endpoint", async () => {
    const seen: string[] = [];
    const api = {
      apiJson: (async (p: string) => {
        if (p === "/me") return { id: "me1", display_name: "Me" };
        throw new Error(`unexpected ${p}`);
      }) as unknown as typeof apiJson,
      fetchAllPages: (async (p: string) => {
        seen.push(p);
        if (p.startsWith("/me/playlists")) {
          return [{ id: "own1", uri: "spotify:playlist:own1", name: "Mine", description: "", public: false, collaborative: false, owner: { id: "me1" }, snapshot_id: "s", items: { total: 1 }, external_urls: {} }];
        }
        return [{ added_at: "2024-01-01T00:00:00Z", item: track("t1") }];
      }) as unknown as typeof fetchAllPages,
      fetchAllFollowedArtists: (async () => []) as unknown as typeof fetchAllFollowedArtists,
    };
    const backup = await fetchBackup(undefined, () => {}, api);
    expect(seen.some((p) => p.startsWith("/playlists/own1/items?"))).toBe(true);
    expect(backup.playlists[0].items[0].uri).toBe("spotify:track:t1");
    expect(backup.playlists[0].trackCount).toBe(1);
    expect(backup.playlists[0].itemsTruncated).toBe(false);
  });

  it("falls back to legacy /tracks only when /items is unknown (404), not on 403", async () => {
    const mk = (itemsStatus: number | null) => {
      const seen: string[] = [];
      return {
        seen,
        api: {
          apiJson: (async (p: string) => {
            if (p === "/me") return { id: "me1", display_name: "Me" };
            throw new Error(`unexpected ${p}`);
          }) as unknown as typeof apiJson,
          fetchAllPages: (async (p: string) => {
            seen.push(p);
            if (p.startsWith("/me/playlists")) {
              return [{ id: "own1", uri: "spotify:playlist:own1", name: "M", description: "", public: false, collaborative: false, owner: { id: "me1" }, snapshot_id: "s", items: { total: 1 }, external_urls: {} }];
            }
            if (p.includes("/items?")) {
              if (itemsStatus !== null) throw Object.assign(new Error(`req failed (${itemsStatus})`), { status: itemsStatus });
              return [{ added_at: "2024-01-01T00:00:00Z", item: track("t1") }];
            }
            return [{ added_at: "2024-01-01T00:00:00Z", track: track("t9") }];
          }) as unknown as typeof fetchAllPages,
          fetchAllFollowedArtists: (async () => []) as unknown as typeof fetchAllFollowedArtists,
        },
      };
    };
    // 404 -> legacy fallback serves the items
    const a = mk(404);
    const ba = await fetchBackup(undefined, () => {}, a.api);
    expect(a.seen.some((p) => p.includes("/playlists/own1/tracks?"))).toBe(true);
    expect(ba.playlists[0].items[0].uri).toBe("spotify:track:t9");
    // 403 -> no fallback, recorded with an ownership explanation
    const b = mk(403);
    const bb = await fetchBackup(undefined, () => {}, b.api);
    expect(b.seen.some((p) => p.includes("/playlists/own1/tracks?"))).toBe(false);
    expect(bb.playlists[0].items).toEqual([]);
    expect(bb.warnings.some((w) => w.includes("M") && w.includes("403") && w.includes("me1"))).toBe(true);
  });
});
