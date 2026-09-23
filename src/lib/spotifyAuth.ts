// Spotify Authorization Code + PKCE. Tokens live in sessionStorage only.

import { codeChallengeS256, generateCodeVerifier, generateState, validateOAuthState } from "./pkce";

export const SPOTIFY_AUTH_URL = "https://accounts.spotify.com/authorize";
export const SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token";

export const READ_SCOPES = [
  "user-library-read",
  "playlist-read-private",
  "playlist-read-collaborative",
  "user-follow-read",
].join(" ");

export const WRITE_SCOPES = [
  "user-library-read",
  "user-library-modify",
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
  "user-follow-read",
  "user-follow-modify",
].join(" ");

export interface StoredTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // epoch ms
  scope: string;
}

const TOKENS_KEY = "sp_backup_tokens";
const STATE_KEY = "sp_backup_oauth_state";
const VERIFIER_KEY = "sp_backup_pkce_verifier";
const CLIENT_KEY = "sp_backup_client_id"; // localStorage (remembered), per spec
const SCOPE_KEY = "sp_backup_scope_kind"; // "read" | "write"

export function redirectUri(): string {
  return `${window.location.origin}/callback`;
}

export function getClientId(): string {
  return window.localStorage.getItem(CLIENT_KEY) ?? "";
}

export function setClientId(id: string): void {
  window.localStorage.setItem(CLIENT_KEY, id.trim());
}

export function clearClientId(): void {
  window.localStorage.removeItem(CLIENT_KEY);
}

export function getScopeKind(): "read" | "write" {
  return (window.sessionStorage.getItem(SCOPE_KEY) as "read" | "write") || "read";
}

function setScopeKind(k: "read" | "write"): void {
  window.sessionStorage.setItem(SCOPE_KEY, k);
}

export function getStoredTokens(): StoredTokens | null {
  try {
    const raw = window.sessionStorage.getItem(TOKENS_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as StoredTokens;
  } catch {
    return null;
  }
}

export function storeTokens(t: StoredTokens): void {
  window.sessionStorage.setItem(TOKENS_KEY, JSON.stringify(t));
}

export function clearTokens(): void {
  window.sessionStorage.removeItem(TOKENS_KEY);
  window.sessionStorage.removeItem(SCOPE_KEY);
}

export async function beginLogin(clientId: string, scopeKind: "read" | "write" = "read"): Promise<void> {
  const clean = clientId.trim();
  if (!clean) throw new Error("Client ID is required.");
  setClientId(clean);
  setScopeKind(scopeKind);
  const verifier = generateCodeVerifier();
  const challenge = await codeChallengeS256(verifier);
  const state = generateState();
  window.sessionStorage.setItem(VERIFIER_KEY, verifier);
  window.sessionStorage.setItem(STATE_KEY, state);
  const scopes = scopeKind === "write" ? WRITE_SCOPES : READ_SCOPES;
  const params = new URLSearchParams({
    client_id: clean,
    response_type: "code",
    redirect_uri: redirectUri(),
    code_challenge_method: "S256",
    code_challenge: challenge,
    state,
    scope: scopes,
  });
  window.location.assign(`${SPOTIFY_AUTH_URL}?${params.toString()}`);
}

/** Exchange an authorization code for tokens (used on /callback). */
export async function exchangeCodeForTokens(code: string, returnedState: string | null): Promise<StoredTokens> {
  const expected = window.sessionStorage.getItem(STATE_KEY);
  const verifier = window.sessionStorage.getItem(VERIFIER_KEY);
  const clientId = getClientId();
  if (!validateOAuthState(returnedState, expected)) {
    throw new Error("OAuth state mismatch. Please try connecting again (possible CSRF).");
  }
  if (!verifier) throw new Error("Missing PKCE verifier. Please start login again.");
  if (!clientId) throw new Error("Missing Client ID. Please enter it on the Setup step.");

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri(),
    client_id: clientId,
    code_verifier: verifier,
  });
  const res = await fetch(SPOTIFY_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Token exchange failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const json = (await res.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope?: string;
  };
  const tokens: StoredTokens = {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: Date.now() + json.expires_in * 1000 - 30_000, // 30s skew
    scope: json.scope ?? "",
  };
  storeTokens(tokens);
  window.sessionStorage.removeItem(STATE_KEY);
  window.sessionStorage.removeItem(VERIFIER_KEY);
  return tokens;
}

export async function refreshAccessToken(): Promise<StoredTokens> {
  const current = getStoredTokens();
  const clientId = getClientId();
  if (!current?.refresh_token) throw new Error("No refresh token available. Please reconnect.");
  if (!clientId) throw new Error("Missing Client ID. Please re-enter it.");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: current.refresh_token,
    client_id: clientId,
  });
  const res = await fetch(SPOTIFY_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    if (res.status === 400 || res.status === 401) {
      clearTokens();
      throw new Error("Refresh token rejected. Please reconnect Spotify.");
    }
    const text = await res.text().catch(() => "");
    throw new Error(`Token refresh failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const json = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  };
  const next: StoredTokens = {
    access_token: json.access_token,
    refresh_token: json.refresh_token ?? current.refresh_token,
    expires_at: Date.now() + json.expires_in * 1000 - 30_000,
    scope: json.scope ?? current.scope,
  };
  storeTokens(next);
  return next;
}

/** Returns a valid access token, refreshing if expired. */
export async function getValidAccessToken(): Promise<string> {
  const t = getStoredTokens();
  if (!t) throw new Error("Not connected. Please connect Spotify first.");
  if (Date.now() < t.expires_at) return t.access_token;
  const refreshed = await refreshAccessToken();
  return refreshed.access_token;
}
