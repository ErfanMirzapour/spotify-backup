# Spotify Archive Case

A free, private backup tool for your Spotify library. Export your playlists, liked songs, saved albums and
followed artists to a portable ZIP archive — then restore that archive into another account if you ever lose
access to the original.

**[Use Spotify Archive Case for free](https://spotify-backup-app.vercel.app).** Everything runs in your browser: authentication goes straight to
Spotify, tokens live in session storage, and your files never leave your computer. There is no backend, no
account, no analytics, and no audio downloading — metadata only.

## How it works

1. **Setup** — bring your own free Spotify app. Because the site holds no Spotify keys (and Spotify limits
   each development-mode app to a handful of users), every person connects through their own Client ID from
   the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard). You need a Spotify account,
   and the app owner needs Premium (Spotify's rule for development-mode apps since February 2026).
2. **Connect** — log in through Spotify's own consent screen. Backups ask for **read-only** scopes; write
   scopes are requested only when you start a restore.
3. **Inspect** — scan liked songs, saved albums, followed artists, and owned/collaborative playlists
   (ordering, duplicates and save dates preserved). Followed playlists you don't own are listed as
   metadata-only, because Spotify doesn't let anyone read their tracks.
4. **Export / Import** — download a `spotify-backup-YYYY-MM-DD.zip` (`manifest.json`, lossless
   `backup.json`, plus CSV reports), or import an archive to preview it.
5. **Result** — restores are additive: existing items are skipped, playlists are recreated private with
   ordering intact, and anything unavailable lands in a downloadable report instead of failing the run.

## Local development

```sh
npm install
npm run dev      # http://127.0.0.1:5173 (register .../callback as the Redirect URI)
npm test         # vitest suite
npm run build    # typecheck + production build into dist/
```

## Deploying to Vercel

No environment variables or build configuration needed — import the repo and Vercel auto-detects the Vite
app (`npm run build`, output `dist/`). Two things to know:

- `vercel.json` already maps `/callback` to the app so Spotify's OAuth redirect lands correctly, and ships
  security headers (CSP restricted to Spotify's auth/API hosts, no framing, no sniffing).
- After deploying, add `https://<your-app>.vercel.app/callback` as a Redirect URI in each Spotify app's
  settings (the Setup step shows the exact URI for whatever domain serves the page).

## Privacy & security

- OAuth Authorization Code + PKCE; no client secret, nothing to leak from a static host.
- Access/refresh tokens in `sessionStorage` only (gone when the tab closes); Client ID in `localStorage`.
- Exports never contain credentials. Content-Security-Policy allows network calls solely to
  `accounts.spotify.com` and `api.spotify.com`.
- Restores are additive: re-running an import skips confirmed-complete playlists and resumes an unfinished
  playlist only if its existing contents match the archive's ordered prefix. If the contents cannot be
  verified or differ from the archive, the report links the destination for manual review.

## Limits (v1)

- Podcasts, episodes, audiobooks, listening history and analytics are not backed up.
- Followed playlists export as metadata-only (re-followed by URI on restore).
- Spotify assigns fresh save dates when items are re-saved; originals stay preserved in the archive.

## Attribution

Library data from Spotify via the [Spotify Web API](https://developer.spotify.com/documentation/web-api);
track links open on Spotify. This project is not affiliated with or endorsed by Spotify.

## License

MIT — see [LICENSE](LICENSE).
