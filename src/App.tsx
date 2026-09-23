import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseArchive, buildArchive } from "./lib/archive";
import { fetchBackup, type BackupProgress } from "./lib/backup";
import type { SpotifyBackupV1 } from "./lib/backupTypes";
import { validateBackup } from "./lib/backupTypes";
import {
  beginLogin,
  clearTokens,
  exchangeCodeForTokens,
  getClientId,
  getScopeKind,
  getStoredTokens,
  redirectUri,
  setClientId,
} from "./lib/spotifyAuth";
import { apiJson } from "./lib/spotifyApi";
import { ALL_SELECTED, reportToCsv, restoreBackup, type RestoreProgress, type RestoreReport, type RestoreSelection } from "./lib/restore";

type Step = 0 | 1 | 2 | 3 | 4;
const STEP_LABELS = ["Setup", "Connect", "Inspect", "Export / Import", "Result"];

interface Profile {
  id: string;
  display_name: string | null;
  email?: string;
  country?: string;
  product?: string;
}

export default function App() {
  const [step, setStep] = useState<Step>(0);
  const [clientId, setClientIdState] = useState(() => getClientId());
  const [connected, setConnected] = useState(() => getStoredTokens() !== null);
  const [scopeKind, setScopeKindState] = useState(() => getScopeKind());
  const [profile, setProfile] = useState<Profile | null>(null);
  const [callbackError, setCallbackError] = useState<string | null>(null);
  const [mode, setMode] = useState<"export" | "import">("export");

  // Backup state
  const [backup, setBackup] = useState<SpotifyBackupV1 | null>(null);
  const [bprog, setBprog] = useState<BackupProgress | null>(null);
  const [berr, setBerr] = useState<string | null>(null);
  const [archiveUrl, setArchiveUrl] = useState<string | null>(null);
  const [archiveName, setArchiveName] = useState<string>("");
  const abortRef = useRef<AbortController | null>(null);

  // Import/restore state
  const [imported, setImported] = useState<SpotifyBackupV1 | null>(null);
  const [importName, setImportName] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [selection, setSelection] = useState<RestoreSelection>(ALL_SELECTED);
  const [rprog, setRprog] = useState<RestoreProgress | null>(null);
  const [rerr, setRerr] = useState<string | null>(null);
  const [report, setReport] = useState<RestoreReport | null>(null);

  const callbackUri = useMemo(() => {
    try {
      return redirectUri();
    } catch {
      return "http://127.0.0.1:5173/callback";
    }
  }, []);

  const loadProfile = useCallback(async () => {
    if (!getStoredTokens()) {
      setConnected(false);
      setProfile(null);
      return;
    }
    try {
      const me = await apiJson<Profile>("/me");
      setProfile(me);
      setConnected(true);
      setScopeKindState(getScopeKind());
    } catch {
      setConnected(false);
      setProfile(null);
    }
  }, []);

  // Handle /callback OAuth return once.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.pathname !== "/callback") {
      void loadProfile();
      return;
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const err = url.searchParams.get("error");
    if (err) {
      setCallbackError(`Spotify refused authorization: ${err}`);
      window.history.replaceState({}, "", "/");
      setStep(1);
      return;
    }
    if (!code) {
      setCallbackError("No authorization code found in the callback URL.");
      window.history.replaceState({}, "", "/");
      setStep(1);
      return;
    }
    exchangeCodeForTokens(code, state)
      .then(() => {
        window.history.replaceState({}, "", "/");
        setCallbackError(null);
        void loadProfile();
        setStep(2);
      })
      .catch((e: unknown) => {
        setCallbackError(e instanceof Error ? e.message : String(e));
        window.history.replaceState({}, "", "/");
        setStep(1);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const saveClientId = () => {
    setClientId(clientId.trim());
    setStep(1);
  };

  const runBackup = async () => {
    setBerr(null);
    setBackup(null);
    setArchiveUrl(null);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const data = await fetchBackup(ctrl.signal, setBprog);
      setBackup(data);
      setStep(3);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        setBerr("Backup cancelled. No file was created.");
      } else {
        setBerr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      abortRef.current = null;
    }
  };

  const downloadArchive = async () => {
    if (!backup) return;
    const { blob, filename } = await buildArchive(backup);
    if (archiveUrl) URL.revokeObjectURL(archiveUrl);
    const url = URL.createObjectURL(blob);
    setArchiveUrl(url);
    setArchiveName(filename);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setStep(4);
  };

  const onPickFile = async (f: File | undefined) => {
    setImportError(null);
    setImported(null);
    setReport(null);
    if (!f) return;
    try {
      const parsed = await parseArchive(f, f.name);
      setImported(parsed.backup);
      setImportName(f.name);
      try {
        const v = validateBackup(parsed.backup);
        void v;
      } catch {
        /* validated inside parseArchive */
      }
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    }
  };

  const runRestore = async () => {
    if (!imported) return;
    setRerr(null);
    setReport(null);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const rep = await restoreBackup(imported, selection, ctrl.signal, setRprog);
      setReport(rep);
      setStep(4);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        setRerr("Restore cancelled. Already-applied items were left in place (restores are additive).");
      } else {
        setRerr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      abortRef.current = null;
    }
  };

  const downloadReport = () => {
    if (!report) return;
    const blob = new Blob([reportToCsv(report)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "restore-report.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const writeAccess = scopeKind === "write";

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">▦</div>
          <div>
            <h1 style={{ fontSize: "1.4rem", margin: 0 }}>Spotify Archive Case</h1>
            <small>Free backup &amp; restore · runs entirely in your browser</small>
          </div>
        </div>
        <div className="row" style={{ marginTop: 0 }}>
          <span className="notice privacy" style={{ marginTop: 0 }}>
            {connected ? `● Connected${profile ? ` as ${profile.display_name ?? profile.id}` : ""}${writeAccess ? " (read+write)" : " (read-only)"}` : "○ Not connected"}
          </span>
          {connected && (
            <button
              className="btn ghost"
              onClick={() => {
                clearTokens();
                setConnected(false);
                setProfile(null);
                setBackup(null);
                setStep(1);
              }}
            >
              Disconnect
            </button>
          )}
        </div>
      </header>

      <div className="layout">
        <nav className="spine" aria-label="Archive progress">
          {STEP_LABELS.map((label, i) => (
            <div key={label}>
              <button
                className="spine-step"
                data-active={step === i}
                data-done={step > i}
                onClick={() => setStep(i as Step)}
                aria-current={step === i ? "step" : undefined}
              >
                <span className="dot" aria-hidden="true">{step > i ? "✓" : i + 1}</span>
                <span>{label}</span>
              </button>
              {i < STEP_LABELS.length - 1 && <div className="rail" aria-hidden="true" />}
            </div>
          ))}
        </nav>

        <main>
          {step === 0 && (
            <section className="card" aria-labelledby="setup-h">
              <h2 id="setup-h">1 · Setup — bring your own free Spotify app</h2>
              <p>
                This tool has no server and holds no Spotify keys, so each person connects through their own free
                app from the{" "}
                <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noreferrer">
                  Spotify Developer Dashboard
                </a>
                . That also sidesteps Spotify&apos;s per-app user limits. You&apos;ll need a Spotify account, and
                the app owner needs Premium (Spotify&apos;s rule for development-mode apps since February 2026).
                Your Client ID is remembered only in this browser — never exported or sent anywhere but Spotify.
              </p>
              <ol>
                <li>
                  In the dashboard, create an app → open Settings → add this exact Redirect URI:{" "}
                  <code className="inline">{callbackUri}</code>
                </li>
                <li>Paste the app&apos;s Client ID below and continue.</li>
              </ol>
              <label className="field" htmlFor="client-id">Spotify Client ID</label>
              <input
                id="client-id"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={clientId}
                onChange={(e) => setClientIdState(e.target.value)}
                placeholder="e.g. 8a1b2c3d4e5f…"
              />
              <div className="row">
                <button className="btn" onClick={saveClientId} disabled={!clientId.trim()}>
                  Save &amp; continue
                </button>
                <button
                  className="btn ghost"
                  onClick={() => {
                    void navigator.clipboard?.writeText(callbackUri).catch(() => {});
                  }}
                >
                  Copy redirect URI
                </button>
              </div>
              <div className="notice privacy">
                <strong>Privacy:</strong> metadata only — playlist names, song titles, artists, save dates. No audio
                or artwork is downloaded. There is no server, no account, no analytics: everything stays in your
                browser, and login tokens live in session storage and vanish when the tab closes.
              </div>
              <div className="notice warn">
                <strong>Limits (v1):</strong> saved podcasts, episodes, audiobooks, listening history and analytics
                are not backed up. Followed playlists export as metadata-only because Spotify blocks reading tracks
                you don&apos;t own. Restored library items get fresh save dates on Spotify&apos;s side.
              </div>
            </section>
          )}

          {step === 1 && (
            <section className="card" aria-labelledby="connect-h">
              <h2 id="connect-h">2 · Connect — through Spotify&apos;s own consent screen</h2>
              {callbackError && <div className="notice error" role="alert">{callbackError}</div>}
              <p>
                Backup needs <code className="inline">read-only</code> access. Write permissions are requested only
                later, when you actually start a restore.
              </p>
              <div className="row">
                <button className="btn" disabled={!getClientId() && !clientId} onClick={() => void beginLogin(clientId || getClientId(), "read")}>
                  Connect with read access
                </button>
                <button className="btn ghost" onClick={() => setStep(0)}>Back to setup</button>
              </div>
              {!clientId && !getClientId() && (
                <div className="notice warn">Enter a Client ID on the Setup step first.</div>
              )}
              {connected && (
                <div className="notice done">
                  Connected{profile ? ` as ${profile.display_name ?? profile.id} (${profile.id})` : ""}.{" "}
                  <button className="btn ghost" onClick={() => setStep(2)}>Continue to inspect →</button>
                </div>
              )}
            </section>
          )}

          {step === 2 && (
            <section className="card" aria-labelledby="inspect-h">
              <h2 id="inspect-h">3 · Inspect — scan your library into memory</h2>
              <p>
                Reads liked songs, saved albums, followed artists, and your owned/collaborative playlists with full
                ordering. Followed playlists you don&apos;t own are listed as metadata-only. Nothing is written.
              </p>
              <div className="row">
                <button className="btn" onClick={() => void runBackup()} disabled={!connected}>
                  Scan my library
                </button>
                {abortRef.current && (
                  <button className="btn danger" onClick={() => abortRef.current?.abort()}>Cancel</button>
                )}
              </div>
              {bprog && (
                <div aria-live="polite">
                  <p><strong>{bprog.stage}</strong></p>
                  <div className="progress" role="progressbar" aria-label={bprog.stage} aria-valuemin={0} aria-valuemax={100} aria-valuenow={bprog.total ? Math.round(Math.min(100, (bprog.done / bprog.total) * 100)) : undefined}>
                    <div style={{ width: bprog.total ? `${Math.min(100, (bprog.done / bprog.total) * 100)}%` : "35%" }} />
                  </div>
                  {bprog.warnings.length > 0 && (
                    <div className="notice warn">{bprog.warnings.map((w) => <div key={w}>{w}</div>)}</div>
                  )}
                </div>
              )}
              {berr && <div className="notice error" role="alert">{berr}</div>}
              {backup && (
                <div className="notice done">
                  <strong>Scanned {backup.source.id}</strong> — {backup.counts.likedSongs} liked songs ·{" "}
                  {backup.counts.savedAlbums} albums · {backup.counts.followedArtists} artists ·{" "}
                  {backup.counts.ownedPlaylists} playlists ({backup.counts.playlistItems} items) +{" "}
                  {backup.counts.followedPlaylistsMeta} followed (metadata-only).
                  {backup.warnings.length > 0 && (
                    <ul>{backup.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
                  )}
                  <div className="row">
                    <div className="tabs" style={{ flex: 1 }}>
                      <button aria-selected={mode === "export"} onClick={() => setMode("export")}>Export ZIP</button>
                      <button aria-selected={mode === "import"} onClick={() => setMode("import")}>Import &amp; restore</button>
                    </div>
                    <button className="btn" onClick={() => setStep(3)}>Continue →</button>
                  </div>
                </div>
              )}
            </section>
          )}

          {step === 3 && (
            <section className="card" aria-labelledby="xfer-h">
              <h2 id="xfer-h">4 · {mode === "export" ? "Export — download your archive" : "Import — restore an archive"}</h2>
              <div className="tabs" role="tablist" aria-label="Export or import">
                <button role="tab" aria-selected={mode === "export"} onClick={() => setMode("export")}>Export ZIP</button>
                <button role="tab" aria-selected={mode === "import"} onClick={() => setMode("import")}>Import &amp; restore</button>
              </div>

              {mode === "export" ? (
                <>
                  {!backup ? (
                    <div className="notice warn">
                      No scan in memory yet. <button className="btn ghost" onClick={() => setStep(2)}>Scan your library first →</button>
                    </div>
                  ) : (
                    <>
                      <p>
                        Produces <code className="inline">spotify-backup-YYYY-MM-DD.zip</code> with{" "}
                        <code className="inline">manifest.json</code>, <code className="inline">backup.json</code>{" "}
                        (lossless restore file), CSV reports, and per-playlist ordered item sheets.
                      </p>
                      <div className="row">
                        <button className="btn" onClick={() => void downloadArchive()}>Download ZIP archive</button>
                      </div>
                      {archiveUrl && (
                        <div className="notice done">
                          Saved <code className="inline">{archiveName}</code>. Keep it somewhere safe — it is the only
                          copy of your ordering and save dates.
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : (
                <>
                  <label className="field" htmlFor="archive-file">Choose a <code className="inline">spotify-backup-*.zip</code> file</label>
                  <input
                    id="archive-file"
                    type="file"
                    accept=".zip,application/zip"
                    onChange={(e) => void onPickFile(e.target.files?.[0])}
                  />
                  {importError && <div className="notice error" role="alert">{importError}</div>}
                  {importName && imported && (
                    <div className="notice privacy">
                      <strong>{importName}</strong> — from <code className="inline">{imported.source.id}</code>,
                      exported {new Date(imported.exportedAt).toLocaleString()}: {imported.likedSongs.length} liked
                      songs · {imported.savedAlbums.length} albums · {imported.followedArtists.length} artists ·{" "}
                      {imported.playlists.length} playlists (+{imported.followedPlaylistsMeta.length} followed
                      metadata-only).
                      {imported.warnings.length > 0 && (
                        <ul>{imported.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
                      )}
                    </div>
                  )}
                  {imported && (
                    <>
                      <fieldset className="checks" style={{ border: "1px solid var(--line)", borderRadius: 8, padding: "0.7rem" }}>
                        <legend>What to restore (additive — existing items are skipped)</legend>
                        {(
                          [
                            ["likedSongs", `Liked songs (${imported.likedSongs.length})`],
                            ["savedAlbums", `Saved albums (${imported.savedAlbums.length})`],
                            ["followedArtists", `Followed artists (${imported.followedArtists.length})`],
                            ["playlists", `Owned/collaborative playlists (${imported.playlists.length}, recreated private)`],
                            ["followedPlaylists", `Followed playlists (${imported.followedPlaylistsMeta.length}, re-follow by URI)`],
                          ] as [keyof RestoreSelection, string][]
                        ).map(([key, label]) => (
                          <label key={key}>
                            <input
                              type="checkbox"
                              checked={selection[key]}
                              onChange={(e) => setSelection((s) => ({ ...s, [key]: e.target.checked }))}
                            />
                            {label}
                          </label>
                        ))}
                      </fieldset>
                      {!writeAccess && (
                        <div className="notice warn">
                          <strong>Write permission needed.</strong> You connected read-only. Clicking below opens
                          Spotify&apos;s consent screen again with write scopes — then re-attach the same ZIP file to
                          continue (redirects clear in-memory files).
                        </div>
                      )}
                      <div className="row">
                        {!writeAccess ? (
                          <button className="btn" onClick={() => void beginLogin(clientId || getClientId(), "write")}>
                            Grant write access &amp; continue
                          </button>
                        ) : (
                          <button className="btn" onClick={() => void runRestore()}>
                            Restore into {profile?.display_name ?? profile?.id ?? "this account"}
                          </button>
                        )}
                        {abortRef.current && (
                          <button className="btn danger" onClick={() => abortRef.current?.abort()}>Cancel</button>
                        )}
                      </div>
                      {rprog && (
                        <div aria-live="polite">
                          <p><strong>{rprog.stage}</strong></p>
                          <div className="progress" role="progressbar" aria-label={rprog.stage} aria-valuemin={0} aria-valuemax={100} aria-valuenow={rprog.total ? Math.round(Math.min(100, (rprog.done / rprog.total) * 100)) : undefined}>
                            <div style={{ width: rprog.total ? `${Math.min(100, (rprog.done / rprog.total) * 100)}%` : "35%" }} />
                          </div>
                        </div>
                      )}
                      {rerr && <div className="notice error" role="alert">{rerr}</div>}
                    </>
                  )}
                </>
              )}
            </section>
          )}

          {step === 4 && (
            <section className="card" aria-labelledby="result-h">
              <h2 id="result-h">5 · Result</h2>
              {mode === "export" ? (
                <>
                  {backup ? (
                    <div className="notice done">
                      <strong>Export ready.</strong> {backup.counts.likedSongs} liked songs,{" "}
                      {backup.counts.savedAlbums} albums, {backup.counts.followedArtists} artists,{" "}
                      {backup.counts.ownedPlaylists} full playlists + {backup.counts.followedPlaylistsMeta}{" "}
                      metadata-only — from {backup.source.id}.
                    </div>
                  ) : (
                    <p>No export yet in this session.</p>
                  )}
                  {archiveUrl ? (
                    <div className="row">
                      <a className="btn" href={archiveUrl} download={archiveName} style={{ textDecoration: "none" }}>
                        Download {archiveName} again
                      </a>
                    </div>
                  ) : (
                    backup && (
                      <div className="row">
                        <button className="btn" onClick={() => void downloadArchive()}>Generate ZIP now</button>
                      </div>
                    )
                  )}
                </>
              ) : (
                <>
                  {!report ? (
                    <p>No restore has run yet. Import an archive on the previous step.</p>
                  ) : (
                    <>
                      <div className="notice done">
                        <strong>Restored into {report.targetUserId}.</strong> {report.restored.likedSongs} liked
                        songs saved · {report.restored.savedAlbums} albums · {report.restored.followedArtists}{" "}
                        artists · {report.restored.playlistsCreated} playlists created (
                        {report.restored.playlistsSkippedExisting} already restored, skipped) ·{" "}
                        {report.restored.playlistTracksAdded} tracks added ·{" "}
                        {report.restored.followedPlaylistsRefollowed} playlists re-followed.
                      </div>
                      {report.notes.map((n) => (
                        <div className="notice privacy" key={n}>{n}</div>
                      ))}
                      <h3>Skipped / needs attention ({report.skipped.length})</h3>
                      {report.skipped.length === 0 ? (
                        <p>Nothing skipped — clean restore.</p>
                      ) : (
                        <>
                          <div style={{ overflowX: "auto" }}>
                            <table className="report">
                              <thead>
                                <tr><th>Category</th><th>Item</th><th>Reason</th></tr>
                              </thead>
                              <tbody>
                                {report.skipped.slice(0, 50).map((s, i) => (
                                  <tr key={i}>
                                    <td>{s.category}</td>
                                    <td>{s.playlist ? `${s.playlist} — ` : ""}{s.name ?? s.uri ?? "?"}</td>
                                    <td>{s.reason}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          {report.skipped.length > 50 && (
                            <p>…and {report.skipped.length - 50} more — download the full report.</p>
                          )}
                          <div className="row">
                            <button className="btn ghost" onClick={downloadReport}>
                              Download full restore report (CSV)
                            </button>
                          </div>
                        </>
                      )}
                    </>
                  )}
                </>
              )}
              <div className="row">
                <button className="btn ghost" onClick={() => setStep(2)}>Back to inspect</button>
              </div>
            </section>
          )}

          <footer className="footer">
            <p>
              Metadata only — no audio or artwork downloads; exports stay on your computer. Library data from
              Spotify via the{" "}
              <a href="https://developer.spotify.com/documentation/web-api" target="_blank" rel="noreferrer">
                Spotify Web API
              </a>
              ; track links open on Spotify. A free, serverless tool — not affiliated with or endorsed by
              Spotify. If you lose the source account, enter a Client ID from the replacement account before
              importing.
            </p>
          </footer>
        </main>
      </div>
    </div>
  );
}
