import { describe, expect, it, vi, beforeEach } from "vitest";
import { apiFetch, apiJson, chunk, fetchAllFollowedArtists, fetchAllPages } from "./spotifyApi";

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

describe("spotifyApi", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("follows absolute `next` pagination links", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonRes({ items: [1, 2], next: "https://api.spotify.com/v1/me/tracks?offset=2&limit=2" }))
      .mockResolvedValueOnce(jsonRes({ items: [3], next: null }));
    const out = await fetchAllPages<number>("/me/tracks?limit=2", { accessToken: "x", fetchFn: fetchFn as typeof fetch });
    expect(out).toEqual([1, 2, 3]);
    expect(fetchFn.mock.calls[1][0]).toBe("https://api.spotify.com/v1/me/tracks?offset=2&limit=2");
  });

  it("honours 429 Retry-After then succeeds", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response("slow", { status: 429, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    const res = await apiFetch("/me", { accessToken: "x", fetchFn: fetchFn as typeof fetch });
    expect(res.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("retries 500s and network failures", async () => {
    const fetchFn = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(new Response("e", { status: 500 }))
      .mockResolvedValueOnce(jsonRes({ ok: 1 }));
    const out = await apiJson<{ ok: number }>("/me", { accessToken: "x", fetchFn: fetchFn as typeof fetch });
    expect(out).toEqual({ ok: 1 });
  });

  it("aborts on cancelled signal", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(fetchAllPages("/me/tracks", { accessToken: "x", signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("pages followed artists via cursors", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonRes({ artists: { items: [{ id: "a" }], cursors: { after: "a" } } }))
      .mockResolvedValueOnce(jsonRes({ artists: { items: [{ id: "b" }], cursors: { after: null } } }));
    const out = await fetchAllFollowedArtists<{ id: string }>({ accessToken: "x", fetchFn: fetchFn as typeof fetch });
    expect(out.map((a) => a.id)).toEqual(["a", "b"]);
  });

  it("chunks arrays", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});
