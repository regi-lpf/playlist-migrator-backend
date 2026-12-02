# playlist-migrator-backend

[![Vercel Deployment](https://img.shields.io/vercel/https/regi-lpf-s2y.vercel.app?style=for-the-badge&label=Frontend)](https://regi-lpf-s2y.vercel.app)
[![Render Deployment](https://img.shields.io/badge/Backend-Render-blue?style=for-the-badge)](https://playlist-migrator-backend.onrender.com)
[![License](https://img.shields.io/github/license/regi-lpf/playlist-migrator-backend?style=for-the-badge)](LICENSE)

Asynchronous, quota-aware Express API and BullMQ worker for the S2Y Spotify-to-YouTube playlist migrator, backed by PostgreSQL (Drizzle ORM) and Redis.

---

## Module Boundaries

- **`server.js`**: Express composition root (`createApp(deps)`), CORS allowlist, cookie parser, `16kb` JSON body limit, optional in-process BullMQ worker startup (`RUN_WORKER !== 'false'`), and idempotent `SIGTERM`/`SIGINT` shutdown (`createShutdownHandler`).
- **`src/config/env.js`**: Startup environment validation (`validateEnv`) and origin normalization (`getEnvConfig`), parsing comma-separated `FRONTEND_URL` entries and automatically pairing `localhost` and `127.0.0.1` loopback origins.
- **`src/routes/`**: Focused HTTP routers (`health.js`, `auth.js`, `migrate.js`, `jobs.js`) accepting injected dependencies for isolated route testing.
- **`src/services/`**: Single-purpose adapters:
  - `authSession.js`: Single-use Redis/in-memory OAuth state & handoff store plus AES-256-GCM Bearer session tokens.
  - `crypto.js`: AES-256-GCM encryption/decryption for persisted YouTube OAuth refresh tokens.
  - `googleAuth.js` & `youtube.js`: Google OAuth 2.0 client, playlist creation, `playlistItems.list` deduplication, and `409`/`503` insertion retries.
  - `spotify.js`: ESM adapter over `@regi_lpf/s2y-spotify` (`parseSpotifyPlaylistId`, `getSpotifyPlaylist`).
  - `quota.js`: Redis-backed Pacific-day quota tracker and `00:00:00 America/Los_Angeles` resume timestamp calculator.
- **`src/db/`, `src/queue/`, `src/worker.js`**: Drizzle PostgreSQL schema and repository (`migration_jobs`, `migration_tracks`), BullMQ queue configuration, and the resumable 50-track batch processor (`processMigrationJob(jobId, deps)`).

---

## HTTP API Contracts

| Method | Path | Responses & Behavior |
|---|---|---|
| `GET` | `/health` | `200 { "status": "ok" }` |
| `GET` | `/auth/youtube` | `302` redirect to Google OAuth 2.0 consent screen with a single-use `state` token |
| `GET` | `/oauth2callback` | `302` redirect to `<FRONTEND_URL>/youtube-auth-success.html#code=<handoff>` setting `HttpOnly` `accessToken` and `refreshToken` cookies; `400` on invalid `code`/`state` or missing `refresh_token`; `500` on token exchange error |
| `POST` | `/auth/exchange` | Exchanges one-time handoff `code` for `200 { sessionToken }` (`Cache-Control: no-store`); `401` if invalid, expired, or reused |
| `GET` | `/check-auth` | `200` when a valid `Authorization: Bearer` token or `refreshToken` cookie is present; `401` otherwise |
| `POST` | `/migrate/spotify-to-youtube` | `202 { jobId, status, totalTracks }`; `400` invalid/missing URLs; `401` missing/expired YouTube auth; `404` missing/private Spotify playlist; `422` playlist has `0` playable tracks; `429 { error, jobId }` active job already in progress for user; `502` YouTube channel verification failure; `503` Spotify `429` rate limit |
| `GET` | `/jobs/:jobId` | `200` public job progress (`status`, `totalTracks`, `migratedTracks`, `failedTracks`, `youtubePlaylistUrl`, `resumeAfter`); `400` non-UUID `jobId`; `404` unknown job |

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `3000` | HTTP server port |
| `FRONTEND_URL` | No | `https://regi-lpf-s2y.vercel.app` | Comma-separated allowed CORS origins; first entry is the OAuth redirect target |
| `GOOGLE_CLIENT_ID` | Yes | — | Google OAuth 2.0 client ID |
| `GOOGLE_CLIENT_SECRET` | Yes | — | Google OAuth 2.0 client secret |
| `GOOGLE_REDIRECT_URI` | Yes | — | OAuth callback URL (e.g. `http://localhost:3000/oauth2callback`) |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string (SSL auto-enabled for `neon.tech` or `sslmode=require`) |
| `REDIS_URL` | Yes | — | Redis connection string (`rediss://` automatically enables TLS for Upstash) |
| `TOKEN_ENCRYPTION_KEY` | Yes | — | 64-char hex or 32-byte base64 key for AES-256-GCM encryption |
| `RUN_WORKER` | No | `true` | Runs the BullMQ worker in-process inside `server.js` unless set to `'false'` |
| `YOUTUBE_DAILY_QUOTA_LIMIT` | No | `9500` | Soft daily YouTube API unit cap before proactively pausing until midnight PT |

---

## Local Development (`docker-compose` + Drizzle)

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
5. Run syntax checks and the test suite:
   ```bash
   npm run check
   npm test
   ```

---

## Scope & Deployment Notes

- **Spotify Embed SSR (`@regi_lpf/s2y-spotify`):** Extracts public playlists (up to **100 tracks**) without Spotify Developer credentials (`CLIENT_ID` / `CLIENT_SECRET`) because Spotify Developer Mode now requires an active Premium subscription for app owners.
- **Neon, Upstash & Render Free Tier:**
  - Use Neon (`?sslmode=require`) for PostgreSQL and Upstash (`rediss://`) for Redis.
  - Keep `RUN_WORKER=true` on a single Render Web Service and schedule an external cron ping to `GET /health` shortly after `00:00 America/Los_Angeles` so paused `paused_quota` jobs resume after daily quota resets.
  - To avoid cross-site third-party cookie restrictions between separate Vercel and Render origins, static frontend assets can alternatively be served from the same Express origin.

---

© Reginaldo Filho ([@regi-lpf](https://github.com/regi-lpf)) · MIT License
