# playlist-migrator-backend

[![Vercel Deployment](https://img.shields.io/vercel/https/regi-lpf-s2y.vercel.app?style=for-the-badge&label=Frontend)](https://regi-lpf-s2y.vercel.app)
[![Render Deployment](https://img.shields.io/badge/Backend-Render-blue?style=for-the-badge)](https://playlist-migrator-backend.onrender.com)
[![License](https://img.shields.io/github/license/regi-lpf/playlist-migrator-frontend?style=for-the-badge)](LICENSE)

**Backend for the Spotify-to-YouTube playlist migrator (S2Y)** — an asynchronous, quota-aware Express API and BullMQ worker backed by PostgreSQL and Redis.

---

## Architecture

- **API Server (`Express`, `server.js`)**: Handles Google/YouTube OAuth 2.0 via `POST /auth/exchange` (`Authorization: Bearer` encrypted session tokens) with `HttpOnly` cookie fallback, validates Spotify/YouTube playlist URLs, extracts public Spotify playlist names and tracks via `@regi_lpf/s2y-spotify` embed SSR (rejecting empty playlists with `422`), encrypts the user's YouTube OAuth refresh token with AES-256-GCM (`src/services/crypto.js`), persists the job and track rows in PostgreSQL, and enqueues a job in BullMQ (`202 Accepted`).
- **Persistence (`Drizzle ORM` + `PostgreSQL` / `Neon`)**: Stores `migration_jobs` and `migration_tracks` (`src/db/schema.js`, `src/db/jobsRepository.js`) so job progress, playlist IDs, failed tracks, and `paused_quota` resume timestamps survive restarts. Encrypted refresh tokens are wiped on job completion or failure.
- **Queue & Resumable Worker (`BullMQ` + `IORedis` / `Upstash`, `src/queue/migrationQueue.js`, `src/worker.js`)**:
  - Processes pending tracks in batches of 50.
  - Searches YouTube via `@regi_lpf/s2y-query` (preferring duration matches within 15s when detailed metadata is available).
  - Deduplicates against existing playlist videos via `youtube.playlistItems.list` (`listPlaylistVideoIds`).
  - Isolates per-track failures (`not_found`, `failed`) without aborting the playlist.
  - Detects YouTube `403 quotaExceeded` / `dailyLimitExceeded` errors (and tracks `YOUTUBE_DAILY_QUOTA_LIMIT`), pauses the job as `paused_quota`, and re-enqueues a delayed BullMQ resume job for the next `00:00:00 America/Los_Angeles` (PST/PDT) + jitter (`src/services/quota.js`).

### Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Health check (`200 { "status": "ok" }`) |
| `GET` | `/auth/youtube` | Starts Google OAuth 2.0 consent flow |
| `GET` | `/oauth2callback` | Sets `HttpOnly` `accessToken` / `refreshToken` cookies and redirects to `FRONTEND_URL` with a one-time handoff `#code=...` |
| `POST` | `/auth/exchange` | Exchanges a one-time handoff `code` for an encrypted stateless `Authorization: Bearer` session token |
| `GET` | `/check-auth` | Returns `200` if authenticated via `Authorization: Bearer` header or auth cookies, else `401` |
| `POST` | `/migrate/spotify-to-youtube` | Accepts `Authorization: Bearer` or auth cookies; persists and enqueues a migration job (`202` with `jobId`, or `429` if user already has an active job) |
| `GET` | `/jobs/:jobId` | Returns public job progress, `youtubePlaylistUrl`, `resumeAfter`, and `failedTracks` |

---

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3000` | HTTP server port |
| `FRONTEND_URL` | No | `https://regi-lpf-s2y.vercel.app` | Allowed CORS origin and OAuth redirect target |
| `GOOGLE_CLIENT_ID` | Yes | — | Google OAuth 2.0 client ID |
| `GOOGLE_CLIENT_SECRET` | Yes | — | Google OAuth 2.0 client secret |
| `GOOGLE_REDIRECT_URI` | Yes | — | OAuth callback URL (e.g. `http://localhost:3000/oauth2callback`) |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string (SSL auto-enabled for `neon.tech` or `sslmode=require`) |
| `REDIS_URL` | Yes | — | Redis connection string (`rediss://...` automatically enables TLS for Upstash) |
| `TOKEN_ENCRYPTION_KEY` | Yes | — | 64-char hex or 32-byte base64 key for AES-256-GCM token encryption |
| `RUN_WORKER` | No | `true` | Runs the BullMQ worker in-process inside `server.js` unless set to `'false'` |
| `YOUTUBE_DAILY_QUOTA_LIMIT` | No | `9500` | Soft daily YouTube API unit cap before proactively pausing until midnight PT |

---

## Local Development (`docker-compose`)

1. Start local PostgreSQL 16 and Redis 7:
   ```bash
   docker-compose up -d
   ```
2. Configure `.env` with `DATABASE_URL=postgresql://s2y:s2y_dev_password@localhost:5432/s2y`, `REDIS_URL=redis://localhost:6379`, Google OAuth credentials, and a 32-byte `TOKEN_ENCRYPTION_KEY` (e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
3. Install dependencies and apply Drizzle migrations:
   ```bash
   npm install
   npm run db:migrate
   ```
4. Start the API + in-process worker (or run `node src/worker.js` separately with `RUN_WORKER=false`):
   ```bash
   npm start
   ```
5. Run syntax checks and tests:
   ```bash
   npm run check
   npm test
   ```

---

## Spotify Policy & Known Limitations

- **Why `@regi_lpf/s2y-spotify` replaced the Spotify Web API**: Spotify removed free-tier Developer Mode apps and now requires an active Spotify Premium subscription for app owners to use official Web API credentials. To keep S2Y working without requiring paid Spotify Developer credentials (`CLIENT_ID` / `CLIENT_SECRET`), the backend extracts playlist metadata via `@regi_lpf/s2y-spotify` using Spotify's public embed SSR HTML.
- **Public playlists only, up to 100 tracks**: The embed SSR endpoint only exposes **public playlists** and caps tracks at **up to 100 tracks per playlist**. This is a deliberate engineering trade-off to stay reliable and avoid fragile unofficial GraphQL/TOTP scraping.

---

## Neon, Upstash & Render Free-Tier Setup

- **Database (Neon)**: Create a Neon PostgreSQL database, set `DATABASE_URL` (with `?sslmode=require`), and run `npm run db:migrate`.
- **Queue (Upstash Redis)**: Create an Upstash Redis database and set `REDIS_URL` using the `rediss://` TLS URI.
- **Compute (Render Web Service)**:
  - Keep `RUN_WORKER=true` so the BullMQ worker runs in-process inside the single free-tier Web Service without needing a paid Background Worker service.
  - Because Render free-tier web services spin down after inactivity, configure a free external cron job (e.g. cron-job.org) to ping `GET /health` shortly after midnight Pacific Time (`00:02 PT`, or e.g. `08:02 UTC` / `07:02 UTC`) so the service wakes up and the BullMQ worker processes any delayed `paused_quota` resume jobs.
- **Optional Unified Static Frontend**: To avoid cross-site third-party cookie restrictions between separate Vercel and Render domains, you can optionally build/copy the frontend static assets into a `public/` folder and serve them from Express via `express.static(...)` on the same origin as the API.

---

© 2025 [@regi-lpf](https://github.com/regi-lpf)
