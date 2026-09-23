// Authenticated Spotify Web API client: refresh, pagination, 429 + retry, cancellation.
import { getValidAccessToken, refreshAccessToken } from "./spotifyAuth";

export const SPOTIFY_API = "https://api.spotify.com/v1";

export interface ApiOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  maxRetries?: number;
  /** Override access token (tests). When set, no refresh is attempted. */
  accessToken?: string;
  fetchFn?: typeof fetch;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === "AbortError";
}

export async function apiFetch(path: string, opts: ApiOptions = {}): Promise<Response> {
  const { method = "GET", body, signal, maxRetries = 4, accessToken, fetchFn = fetch } = opts;
  let token = accessToken ?? (await getValidAccessToken());
  let refreshedOnce = false;

  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    let res: Response;
    try {
      res = await fetchFn(`${SPOTIFY_API}${path}`, {
        method,
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      if (isAbort(e)) throw e;
      if (attempt >= maxRetries) throw e;
      await sleep(Math.min(1000 * 2 ** attempt, 8000));
      continue;
    }

    if (res.status === 401 && !accessToken && !refreshedOnce) {
      // Expired token mid-run: refresh once and retry without consuming a retry.
      refreshedOnce = true;
      token = (await refreshAccessToken()).access_token;
      continue;
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("Retry-After") ?? "1");
      const waitMs = (Number.isFinite(retryAfter) ? retryAfter : 1) * 1000 + 250;
      if (attempt >= maxRetries) return res;
      await sleep(Math.min(waitMs, 30_000));
      continue;
    }
    if (res.status >= 500 && attempt < maxRetries) {
      await sleep(Math.min(800 * 2 ** attempt, 8000));
      continue;
    }
    return res;
  }
}

export async function apiJson<T>(path: string, opts: ApiOptions = {}): Promise<T> {
  const res = await apiFetch(path, opts);
  if (res.status === 403) {
    const text = await res.text().catch(() => "");
    throw Object.assign(new Error(`Spotify forbade this request (403): ${text.slice(0, 200)}`), { status: 403 });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`Spotify request failed (${res.status}): ${text.slice(0, 300)}`);
    Object.assign(err, { status: res.status });
    throw err;
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export interface Paging<T> {
  items: T[];
  next: string | null;
  total?: number;
  limit?: number;
  offset?: number;
}

/** Follow `next` links until exhausted. `next` may be absolute; convert to relative path. */
export async function fetchAllPages<T>(
  firstPath: string,
  opts: ApiOptions = {},
  onPage?: (items: T[], pageIndex: number) => void,
): Promise<T[]> {
  const out: T[] = [];
  let path: string | null = firstPath;
  let page = 0;
  while (path) {
    const data: Paging<T> = await apiJson<Paging<T>>(path, opts);
    out.push(...(data.items ?? []));
    onPage?.(data.items ?? [], page);
    page++;
    path = data.next ? toRelativePath(data.next) : null;
  }
  return out;
}

export function toRelativePath(absoluteOrRelative: string): string {
  try {
    if (absoluteOrRelative.startsWith("http")) {
      const u = new URL(absoluteOrRelative);
      return u.pathname.replace(/^\/v1/, "") + u.search;
    }
    return absoluteOrRelative;
  } catch {
    return absoluteOrRelative;
  }
}

/** Cursor pagination for /me/following?type=artist (uses `after` + cursors). */
export async function fetchAllFollowedArtists<T>(
  opts: ApiOptions = {},
  onPage?: (items: T[], pageIndex: number) => void,
): Promise<T[]> {
  const out: T[] = [];
  let after: string | null = null;
  let page = 0;
  for (;;) {
    const path: string = `/me/following?type=artist&limit=50${after ? `&after=${after}` : ""}`;
    const data: { artists: Paging<T> & { cursors?: { after?: string | null } } } = await apiJson<{
      artists: Paging<T> & { cursors?: { after?: string | null } };
    }>(path, opts);
    const items: T[] = data.artists.items ?? [];
    out.push(...items);
    onPage?.(items, page);
    page++;
    const nextAfter: string | null = data.artists.cursors?.after ?? null;
    if (!nextAfter || items.length === 0) break;
    after = nextAfter;
  }
  return out;
}

/** Split an array into chunks of size n. */
export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
