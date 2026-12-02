import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/db/schema.js';
import { createDb } from '../src/db/index.js';
import { createJobsRepository } from '../src/db/jobsRepository.js';
import { encryptToken, decryptToken } from '../src/services/crypto.js';

const HEX_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ALT_HEX_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const BASE64_KEY = Buffer.from(HEX_KEY, 'hex').toString('base64');

/**
 * Split top-level comma-separated SQL expressions without splitting inside parentheses or quotes.
 */
function splitSqlList(input) {
  const items = [];
  let current = '';
  let depth = 0;
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'" && input[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ',' && depth === 0) {
        items.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function unquoteCol(expr) {
  const cleaned = expr.replace(/^"[^"]+"\./, '').trim();
  return cleaned.replace(/^"|"$/g, '');
}

function resolveSqlValue(token, params) {
  const t = token.trim();
  if (t.startsWith('$')) {
    return params[Number(t.slice(1)) - 1];
  }
  if (t === 'null') return null;
  if (t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1);
  }
  if (/^-?\d+$/.test(t)) return Number(t);
  return t;
}

/**
 * Create a lightweight in-memory pg Pool stub wrapped by real Drizzle ORM.
 */
function createInMemoryDrizzle() {
  const jobs = [];
  const tracks = [];
  let nextTrackId = 1;

  const projectRows = (rows, cols) =>
    rows.map((row) => cols.map((col) => row[col] ?? null));

  const executeQuery = async (queryInput, explicitParams) => {
    const text = (typeof queryInput === 'string' ? queryInput : queryInput.text).trim();
    const params =
      (typeof queryInput === 'string' ? explicitParams : queryInput.values ?? explicitParams) || [];

    if (text === 'begin' || text === 'commit' || text === 'rollback') {
      return { rows: [], fields: [] };
    }

    // INSERT INTO "migration_jobs"
    if (text.startsWith('insert into "migration_jobs"')) {
      const match = text.match(/^insert into "migration_jobs" \(([^)]+)\) values (.+?) returning (.+)$/);
      assert.ok(match, `Unexpected insert SQL: ${text}`);
      const cols = splitSqlList(match[1]).map(unquoteCol);
      const valGroup = match[2].replace(/^\(|\)$/g, '');
      const valTokens = splitSqlList(valGroup);
      const retCols = splitSqlList(match[3]).map(unquoteCol);

      const now = new Date();
      const row = {
        id: crypto.randomUUID(),
        youtube_user_id: null,
        spotify_playlist_id: null,
        youtube_playlist_id: null,
        playlist_name: null,
        status: 'queued',
        encrypted_refresh_token: null,
        error_message: null,
        total_tracks: 0,
        inserted_count: 0,
        failed_count: 0,
        resume_after: null,
        created_at: now,
        updated_at: now
      };

      cols.forEach((col, i) => {
        if (valTokens[i] !== 'default') {
          row[col] = resolveSqlValue(valTokens[i], params);
        }
      });

      jobs.push(row);
      return { rows: projectRows([row], retCols), fields: [] };
    }

    // INSERT INTO "migration_tracks"
    if (text.startsWith('insert into "migration_tracks"')) {
      const match = text.match(/^insert into "migration_tracks" \(([^)]+)\) values (.+)$/);
      assert.ok(match, `Unexpected insert tracks SQL: ${text}`);
      const cols = splitSqlList(match[1]).map(unquoteCol);
      const groups = splitSqlList(match[2]).map((g) => g.replace(/^\(|\)$/g, ''));

      for (const group of groups) {
        const valTokens = splitSqlList(group);
        const row = {
          id: nextTrackId++,
          job_id: null,
          position: 0,
          artist: '',
          track_name: '',
          duration_ms: null,
          youtube_video_id: null,
          status: 'pending',
          error_message: null
        };
        cols.forEach((col, i) => {
          if (valTokens[i] !== 'default') {
            row[col] = resolveSqlValue(valTokens[i], params);
          }
        });
        tracks.push(row);
      }

      return { rows: [], fields: [] };
    }

    // SELECT FROM "migration_jobs"
    if (text.includes('from "migration_jobs"')) {
      const match = text.match(
        /^select (.+?) from "migration_jobs"(?: where (.+?))?(?: order by (.+?))?(?: limit (\$\d+|\d+))?$/
      );
      assert.ok(match, `Unexpected select jobs SQL: ${text}`);
      const selectCols = splitSqlList(match[1]).map(unquoteCol);
      const whereClause = match[2];
      const orderClause = match[3];
      const limitToken = match[4];

      let result = [...jobs];
      if (whereClause) {
        if (whereClause.includes('in (')) {
          const m = whereClause.match(
            /"migration_jobs"\."youtube_user_id" = (\$\d+) and "migration_jobs"\."status" in \(([^)]+)\)/
          );
          assert.ok(m, `Unexpected jobs IN where clause: ${whereClause}`);
          const userId = resolveSqlValue(m[1], params);
          const statuses = splitSqlList(m[2]).map((t) => resolveSqlValue(t, params));
          result = result.filter(
            (r) => r.youtube_user_id === userId && statuses.includes(r.status)
          );
        } else {
          const m = whereClause.match(/"migration_jobs"\."id" = (\$\d+)/);
          assert.ok(m, `Unexpected jobs where clause: ${whereClause}`);
          const jobId = resolveSqlValue(m[1], params);
          result = result.filter((r) => r.id === jobId);
        }
      }

      if (orderClause && orderClause.includes('"created_at" desc')) {
        result.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      }
      if (limitToken) {
        const limit = resolveSqlValue(limitToken, params);
        result = result.slice(0, limit);
      }

      return { rows: projectRows(result, selectCols), fields: [] };
    }

    // SELECT FROM "migration_tracks"
    if (text.includes('from "migration_tracks"')) {
      const match = text.match(
        /^select (.+?) from "migration_tracks"(?: where (.+?))?(?: order by (.+?))?(?: limit (\$\d+|\d+))?$/
      );
      assert.ok(match, `Unexpected select tracks SQL: ${text}`);
      const selectCols = splitSqlList(match[1]).map(unquoteCol);
      const whereClause = match[2];
      const orderClause = match[3];
      const limitToken = match[4];

      let result = [...tracks];
      if (whereClause) {
        if (whereClause.includes('in (')) {
          const m = whereClause.match(
            /"migration_tracks"\."job_id" = (\$\d+) and "migration_tracks"\."status" in \(([^)]+)\)/
          );
          assert.ok(m, `Unexpected tracks IN where clause: ${whereClause}`);
          const jobId = resolveSqlValue(m[1], params);
          const statuses = splitSqlList(m[2]).map((t) => resolveSqlValue(t, params));
          result = result.filter((r) => r.job_id === jobId && statuses.includes(r.status));
        } else {
          const m = whereClause.match(
            /"migration_tracks"\."job_id" = (\$\d+) and "migration_tracks"\."status" = (\$\d+)/
          );
          assert.ok(m, `Unexpected tracks where clause: ${whereClause}`);
          const jobId = resolveSqlValue(m[1], params);
          const status = resolveSqlValue(m[2], params);
          result = result.filter((r) => r.job_id === jobId && r.status === status);
        }
      }

      if (orderClause && orderClause.includes('"position" asc')) {
        result.sort((a, b) => a.position - b.position);
      }
      if (limitToken) {
        const limit = resolveSqlValue(limitToken, params);
        result = result.slice(0, limit);
      }

      return { rows: projectRows(result, selectCols), fields: [] };
    }

    // UPDATE "migration_tracks"
    if (text.startsWith('update "migration_tracks"')) {
      const match = text.match(
        /^update "migration_tracks" set (.+?) where (.+?) returning (.+)$/
      );
      assert.ok(match, `Unexpected update tracks SQL: ${text}`);
      const assignments = splitSqlList(match[1]);
      const whereMatch = match[2].match(
        /"migration_tracks"\."id" = (\$\d+) and "migration_tracks"\."job_id" = (\$\d+)/
      );
      assert.ok(whereMatch, `Unexpected update tracks where clause: ${match[2]}`);
      const trackId = resolveSqlValue(whereMatch[1], params);
      const jobId = resolveSqlValue(whereMatch[2], params);
      const retCols = splitSqlList(match[3]).map(unquoteCol);

      const updated = [];
      for (const row of tracks) {
        if (row.id === trackId && row.job_id === jobId) {
          for (const assignment of assignments) {
            const [lhs, rhs] = assignment.split('=').map((s) => s.trim());
            row[unquoteCol(lhs)] = resolveSqlValue(rhs, params);
          }
          updated.push(row);
        }
      }

      return { rows: projectRows(updated, retCols), fields: [] };
    }

    // UPDATE "migration_jobs"
    if (text.startsWith('update "migration_jobs"')) {
      const match = text.match(
        /^update "migration_jobs" set (.+?) where "migration_jobs"\."id" = (\$\d+)(?: returning (.+))?$/
      );
      assert.ok(match, `Unexpected update jobs SQL: ${text}`);
      const assignments = splitSqlList(match[1]);
      const jobId = resolveSqlValue(match[2], params);
      const retCols = match[3] ? splitSqlList(match[3]).map(unquoteCol) : [];

      const updated = [];
      for (const row of jobs) {
        if (row.id === jobId) {
          for (const assignment of assignments) {
            const eqIdx = assignment.indexOf('=');
            const col = unquoteCol(assignment.slice(0, eqIdx));
            const rhs = assignment.slice(eqIdx + 1).trim();
            if (rhs === '"migration_jobs"."inserted_count" + 1') {
              row.inserted_count += 1;
            } else if (rhs === '"migration_jobs"."failed_count" + 1') {
              row.failed_count += 1;
            } else {
              row[col] = resolveSqlValue(rhs, params);
            }
          }
          updated.push(row);
        }
      }

      return {
        rows: retCols.length > 0 ? projectRows(updated, retCols) : [],
        fields: []
      };
    }

    throw new Error(`Unhandled SQL in in-memory stub: ${text}`);
  };

  const client = {
    query: executeQuery,
    release: () => {}
  };

  const fakePool = {
    query: executeQuery,
    connect: async () => client
  };

  const db = drizzle(fakePool, { schema });
  return { db, jobs, tracks };
}

test('AES-256-GCM crypto helper encrypts/decrypts with hex and base64 keys and rejects tampering', () => {
  const token = '1//0g_example_youtube_refresh_token_12345';

  const cipherHex1 = encryptToken(token, HEX_KEY);
  const cipherHex2 = encryptToken(token, HEX_KEY);
  assert.notEqual(cipherHex1, cipherHex2, 'Random 12-byte IV must produce unique ciphertexts');
  assert.equal(decryptToken(cipherHex1, HEX_KEY), token);
  assert.equal(decryptToken(cipherHex2, BASE64_KEY), token);

  const cipherBase64 = encryptToken(token, BASE64_KEY);
  assert.equal(decryptToken(cipherBase64, HEX_KEY), token);

  // Wrong key fails
  assert.throws(() => decryptToken(cipherHex1, ALT_HEX_KEY), /Failed to decrypt token/);

  // Tampered ciphertext fails
  const [ivB64, tagB64, dataB64] = cipherHex1.split(':');
  const dataBuf = Buffer.from(dataB64, 'base64');
  dataBuf[0] ^= 0xff;
  const tamperedPayload = `${ivB64}:${tagB64}:${dataBuf.toString('base64')}`;
  assert.throws(() => decryptToken(tamperedPayload, HEX_KEY), /Failed to decrypt token/);

  // Tampered auth tag fails
  const tagBuf = Buffer.from(tagB64, 'base64');
  tagBuf[0] ^= 0xff;
  assert.throws(
    () => decryptToken(`${ivB64}:${tagBuf.toString('base64')}:${dataB64}`, HEX_KEY),
    /Failed to decrypt token/
  );

  // Invalid inputs & malformed payloads throw clear errors
  assert.throws(() => encryptToken('', HEX_KEY), /non-empty string/);
  assert.throws(() => encryptToken(token, 'short-key'), /64-char hex or 32-byte base64/);
  assert.throws(() => decryptToken('not-valid-payload', HEX_KEY), /Invalid encrypted token payload format/);
  assert.throws(
    () => decryptToken(`${Buffer.alloc(8).toString('base64')}:${tagB64}:${dataB64}`, HEX_KEY),
    /Invalid encrypted token IV length/
  );
  assert.throws(
    () => decryptToken(`${ivB64}:${Buffer.alloc(12).toString('base64')}:${dataB64}`, HEX_KEY),
    /Invalid encrypted token auth tag length/
  );
});

test('createDb validates URL and configures SSL for Neon or sslmode=require', async () => {
  assert.throws(() => createDb(''), /DATABASE_URL is required/);

  const local = createDb('postgresql://s2y:s2y_dev_password@localhost:5432/s2y');
  assert.equal(local.pool.options.ssl, undefined);
  await local.pool.end();

  const neon = createDb('postgresql://user:pass@ep-cool-host.us-east-2.aws.neon.tech/s2y');
  assert.deepEqual(neon.pool.options.ssl, { rejectUnauthorized: false });
  await neon.pool.end();

  const sslRequire = createDb('postgresql://user:pass@db.example.com/s2y?sslmode=require');
  assert.deepEqual(sslRequire.pool.options.ssl, { rejectUnauthorized: false });
  await sslRequire.pool.end();
});

test('createJobsRepository handles full lifecycle of jobs and tracks without leaking tokens', async () => {
  const { db, jobs, tracks } = createInMemoryDrizzle();
  const repo = createJobsRepository(db);

  // 1. Create job with tracks
  const created = await repo.createJobWithTracks({
    youtubeUserId: 'yt_channel_1',
    spotifyPlaylistId: 'sp_playlist_1',
    youtubePlaylistId: null,
    playlistName: 'Late Night Coding',
    encryptedRefreshToken: 'iv:tag:secret',
    tracks: [
      { artist: 'Artist A', track: 'Song 1', durationMs: 210000 },
      { artist: 'Artist B', track: 'Song 2', durationMs: 185000 },
      { artist: 'Artist C', track: 'Song 3', durationMs: 240000 }
    ]
  });

  assert.ok(created.id);
  assert.equal(created.status, 'queued');
  assert.equal(created.totalTracks, 3);
  assert.equal(created.encryptedRefreshToken, 'iv:tag:secret');
  assert.equal(tracks.length, 3);

  // 2. findActiveJobForUser returns active job
  const active = await repo.findActiveJobForUser('yt_channel_1');
  assert.equal(active?.id, created.id);
  assert.equal(await repo.findActiveJobForUser('other_user'), null);

  // 3. getJobById returns job
  const fetched = await repo.getJobById(created.id);
  assert.equal(fetched?.playlistName, 'Late Night Coding');
  assert.equal(await repo.getJobById(crypto.randomUUID()), null);

  // 4. setJobRunning & setYoutubePlaylistId
  const running = await repo.setJobRunning(created.id);
  assert.equal(running?.status, 'running');

  const withPlaylist = await repo.setYoutubePlaylistId(created.id, 'PL_YT_999');
  assert.equal(withPlaylist?.youtubePlaylistId, 'PL_YT_999');

  // 5. getNextPendingTracks respects position ASC and limit
  const batch = await repo.getNextPendingTracks(created.id, 2);
  assert.equal(batch.length, 2);
  assert.deepEqual(
    batch.map((t) => t.position),
    [0, 1]
  );

  // 6. markTrackStatus updates track and increments counters
  const track0 = batch[0];
  const track1 = batch[1];
  const remainingBatch = await repo.getNextPendingTracks(created.id, 10);
  const track2 = remainingBatch[2];

  await repo.markTrackStatus(created.id, track2.id, {
    status: 'failed',
    errorMessage: 'API error'
  });
  await repo.markTrackStatus(created.id, track0.id, {
    status: 'inserted',
    youtubeVideoId: 'vid_001'
  });
  await repo.markTrackStatus(created.id, track1.id, {
    status: 'not_found',
    errorMessage: 'No search match'
  });

  // No pending tracks left
  assert.deepEqual(await repo.getNextPendingTracks(created.id), []);

  // 7. pauseJobForQuota stores paused_quota + resumeAfter
  const resumeAt = new Date('2026-12-03T08:00:00.000Z');
  const paused = await repo.pauseJobForQuota(created.id, resumeAt);
  assert.equal(paused?.status, 'paused_quota');
  assert.equal(paused?.resumeAfter?.toISOString(), resumeAt.toISOString());

  // Still active while paused_quota
  assert.equal((await repo.findActiveJobForUser('yt_channel_1'))?.id, created.id);

  // 8. getJobStatus hides encryptedRefreshToken and sorts failedTracks by position ASC
  const status = await repo.getJobStatus(created.id);
  assert.ok(status);
  assert.equal('encryptedRefreshToken' in status, false);
  assert.equal(status.jobId, created.id);
  assert.equal(status.status, 'paused_quota');
  assert.equal(status.totalTracks, 3);
  assert.equal(status.insertedCount, 1);
  assert.equal(status.failedCount, 2);
  assert.equal(status.youtubePlaylistUrl, 'https://www.youtube.com/playlist?list=PL_YT_999');
  assert.equal(status.resumeAfter?.toISOString(), resumeAt.toISOString());
  assert.equal(status.errorMessage, null);
  assert.deepEqual(status.failedTracks, [
    {
      position: 1,
      artist: 'Artist B',
      trackName: 'Song 2',
      status: 'not_found',
      errorMessage: 'No search match'
    },
    {
      position: 2,
      artist: 'Artist C',
      trackName: 'Song 3',
      status: 'failed',
      errorMessage: 'API error'
    }
  ]);

  // 9. completeJob clears encryptedRefreshToken, resumeAfter, and errorMessage
  const completed = await repo.completeJob(created.id);
  assert.equal(completed?.status, 'completed');
  assert.equal(completed?.errorMessage, null);
  assert.equal(completed?.encryptedRefreshToken, null);
  assert.equal(completed?.resumeAfter, null);
  assert.equal(await repo.findActiveJobForUser('yt_channel_1'), null);

  // 10. failJob persists errorMessage and clears encryptedRefreshToken and resumeAfter
  const failedJob = await repo.createJobWithTracks({
    youtubeUserId: 'yt_channel_2',
    spotifyPlaylistId: 'sp_playlist_2',
    playlistName: 'Broken Mix',
    encryptedRefreshToken: 'iv:tag:secret2',
    tracks: []
  });
  await repo.pauseJobForQuota(failedJob.id, resumeAt);
  const failed = await repo.failJob(failedJob.id, 'Playlist not found');
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.errorMessage, 'Playlist not found');
  assert.equal(failed?.encryptedRefreshToken, null);
  assert.equal(failed?.resumeAfter, null);
  assert.equal(await repo.findActiveJobForUser('yt_channel_2'), null);
  const failedStatus = await repo.getJobStatus(failedJob.id);
  assert.equal(failedStatus?.youtubePlaylistUrl, null);
  assert.equal(failedStatus?.errorMessage, 'Playlist not found');
  assert.equal(jobs.length, 2);
});
