import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';
import { encryptToken } from '../src/services/crypto.js';
import { listPlaylistVideoIds } from '../src/services/youtube.js';
import {
  isQuotaExceededError,
  getNextMidnightPacificDate,
  getPacificDateKey,
  createQuotaTracker
} from '../src/services/quota.js';
import { enqueueMigrationJob } from '../src/queue/migrationQueue.js';
import { processMigrationJob } from '../src/worker.js';

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

function createInMemoryJobsRepo(initialJob, initialTracks) {
  const job = { ...initialJob };
  const tracks = initialTracks.map((t) => ({ ...t }));

  return {
    job,
    tracks,
    async getJobById(jobId) {
      return job.id === jobId ? { ...job } : null;
    },
    async setJobRunning(jobId) {
      assert.equal(jobId, job.id);
      job.status = 'running';
      job.errorMessage = null;
      return { ...job };
    },
    async setYoutubePlaylistId(jobId, youtubePlaylistId) {
      assert.equal(jobId, job.id);
      job.youtubePlaylistId = youtubePlaylistId;
      return { ...job };
    },
    async getNextPendingTracks(jobId, limit = 50) {
      assert.equal(jobId, job.id);
      return tracks
        .filter((t) => t.status === 'pending')
        .sort((a, b) => a.position - b.position)
        .slice(0, limit)
        .map((t) => ({ ...t }));
    },
    async markTrackStatus(jobId, trackId, { status, youtubeVideoId = null, errorMessage = null }) {
      assert.equal(jobId, job.id);
      const track = tracks.find((t) => t.id === trackId);
      assert.ok(track);
      track.status = status;
      track.youtubeVideoId = youtubeVideoId;
      track.errorMessage = errorMessage;
      if (status === 'inserted') job.insertedCount += 1;
      if (status === 'failed' || status === 'not_found') job.failedCount += 1;
      return { ...track };
    },
    async pauseJobForQuota(jobId, resumeAfterDate) {
      assert.equal(jobId, job.id);
      job.status = 'paused_quota';
      job.resumeAfter = resumeAfterDate;
      return { ...job };
    },
    async completeJob(jobId) {
      assert.equal(jobId, job.id);
      job.status = 'completed';
      job.errorMessage = null;
      job.encryptedRefreshToken = null;
      job.resumeAfter = null;
      return { ...job };
    },
    async failJob(jobId, errorMessage = null) {
      assert.equal(jobId, job.id);
      job.status = 'failed';
      job.errorMessage = errorMessage;
      job.encryptedRefreshToken = null;
      job.resumeAfter = null;
      return { ...job };
    }
  };
}

test('GET /health returns 200 ok', async () => {
  const app = createApp({ config: { frontendUrl: 'https://frontend.example' } });
  const server = await startTestServer(app);
  try {
    const res = await fetch(`${server.baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  } finally {
    await server.close();
  }
});

test('GET /jobs/:jobId validates UUID, handles 404, and returns 200 status payload', async () => {
  const validJobId = '11111111-1111-4111-8111-111111111111';
  const missingJobId = '22222222-2222-4222-8222-222222222222';
  const expectedStatus = {
    jobId: validJobId,
    status: 'running',
    playlistName: 'Roadtrip',
    totalTracks: 10,
    insertedCount: 4,
    failedCount: 1,
    youtubePlaylistUrl: 'https://www.youtube.com/playlist?list=PL_123',
    resumeAfter: null,
    failedTracks: [
      { position: 2, artist: 'Artist', trackName: 'Missing', status: 'not_found', errorMessage: 'No match' }
    ]
  };

  const app = createApp({
    config: { frontendUrl: 'https://frontend.example' },
    jobsRepo: {
      getJobStatus: async (id) => (id === validJobId ? expectedStatus : null)
    }
  });

  const server = await startTestServer(app);
  try {
    const invalidRes = await fetch(`${server.baseUrl}/jobs/not-a-uuid`);
    assert.equal(invalidRes.status, 400);
    assert.deepEqual(await invalidRes.json(), { error: 'Invalid job ID' });

    const missingRes = await fetch(`${server.baseUrl}/jobs/${missingJobId}`);
    assert.equal(missingRes.status, 404);
    assert.deepEqual(await missingRes.json(), { error: 'Job not found' });

    const okRes = await fetch(`${server.baseUrl}/jobs/${validJobId}`);
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), expectedStatus);
  } finally {
    await server.close();
  }
});

test('POST /migrate/spotify-to-youtube enqueues job (202) and blocks concurrent user job (429)', async () => {
  const activeJobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const newJobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let hasActive = false;
  const enqueued = [];

  const app = createApp({
    config: {
      frontendUrl: 'https://frontend.example',
      spotifyClientId: 'sid',
      spotifyClientSecret: 'ssec',
      tokenEncryptionKey: TEST_KEY
    },
    jobsRepo: {
      findActiveJobForUser: async () => (hasActive ? { id: activeJobId, status: 'running' } : null),
      createJobWithTracks: async (input) => {
        assert.equal(input.youtubePlaylistId, 'PL_EXISTING');
        assert.equal(input.playlistName, 'Existing Target Playlist');
        assert.equal(input.tracks.length, 1);
        return { id: newJobId, status: 'queued' };
      }
    },
    migrationQueue: {
      add: async (name, data, opts) => {
        enqueued.push({ name, data, opts });
      }
    },
    createYouTubeClient: () => ({}),
    getAuthenticatedUserId: async () => 'yt_user_1',
    getSpotifyToken: async () => 'sp_tok',
    getSpotifyPlaylistName: async () => 'Existing Target Playlist',
    getSpotifyTracks: async () => [{ artist: 'A', track: 'T', durationMs: 200000 }]
  });

  const server = await startTestServer(app);
  try {
    const firstRes = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'accessToken=at; refreshToken=rt_secret'
      },
      body: JSON.stringify({
        spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
        youtubeUrl: 'https://www.youtube.com/playlist?list=PL_EXISTING'
      })
    });
    assert.equal(firstRes.status, 202);
    assert.deepEqual(await firstRes.json(), {
      jobId: newJobId,
      status: 'queued',
      totalTracks: 1
    });
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].opts.jobId, newJobId);

    hasActive = true;
    const secondRes = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'accessToken=at; refreshToken=rt_secret'
      },
      body: JSON.stringify({
        spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
      })
    });
    assert.equal(secondRes.status, 429);
    assert.deepEqual(await secondRes.json(), {
      error: 'Migration already in progress for this user',
      jobId: activeJobId
    });
  } finally {
    await server.close();
  }
});

test('enqueueMigrationJob uses unique resume jobId when delayed', async () => {
  const calls = [];
  const queue = {
    add: async (name, data, opts) => {
      calls.push({ name, data, opts });
    }
  };

  await enqueueMigrationJob(queue, 'job-1');
  assert.equal(calls[0].opts.jobId, 'job-1');
  assert.equal(calls[0].opts.delay, undefined);
  assert.equal(calls[0].opts.removeOnComplete, true);
  assert.equal(calls[0].opts.removeOnFail, 100);

  await enqueueMigrationJob(queue, 'job-1', 60000);
  assert.match(calls[1].opts.jobId, /^job-1:resume:\d+$/);
  assert.equal(calls[1].opts.delay, 60000);
});

test('listPlaylistVideoIds paginates all playlist items into a Set', async () => {
  const pages = [];
  const mockYoutube = {
    playlistItems: {
      list: async ({ pageToken }) => {
        pages.push(pageToken || null);
        if (!pageToken) {
          return {
            data: {
              items: [
                { contentDetails: { videoId: 'vid_1' } },
                { contentDetails: { videoId: 'vid_2' } }
              ],
              nextPageToken: 'page_2'
            }
          };
        }
        return {
          data: {
            items: [{ contentDetails: { videoId: 'vid_3' } }],
            nextPageToken: undefined
          }
        };
      }
    }
  };

  let pageCallbacks = 0;
  const ids = await listPlaylistVideoIds(mockYoutube, 'PL_123', {
    onPage: async () => {
      pageCallbacks += 1;
    }
  });
  assert.deepEqual(pages, [null, 'page_2']);
  assert.equal(pageCallbacks, 2);
  assert.deepEqual([...ids], ['vid_1', 'vid_2', 'vid_3']);
});

test('processMigrationJob creates playlist, deduplicates, isolates errors, and wipes token on completion', async () => {
  const jobId = '33333333-3333-4333-8333-333333333333';
  const encryptedRefreshToken = encryptToken('user_refresh_token', TEST_KEY);
  const repo = createInMemoryJobsRepo(
    {
      id: jobId,
      youtubeUserId: 'yt_1',
      spotifyPlaylistId: 'sp_1',
      youtubePlaylistId: null,
      playlistName: 'My Playlist',
      status: 'queued',
      encryptedRefreshToken,
      totalTracks: 4,
      insertedCount: 0,
      failedCount: 0,
      resumeAfter: null
    },
    [
      { id: 1, jobId, position: 0, artist: 'Artist A', trackName: 'Song A', durationMs: 180000, status: 'pending' },
      { id: 2, jobId, position: 1, artist: 'Artist A', trackName: 'Song A Dup', durationMs: 180000, status: 'pending' },
      { id: 3, jobId, position: 2, artist: 'Missing', trackName: 'Unknown', durationMs: 200000, status: 'pending' },
      { id: 4, jobId, position: 3, artist: 'Broken', trackName: 'Error Song', durationMs: 210000, status: 'pending' }
    ]
  );

  const inserted = [];
  let createdPlaylistCalls = 0;

  await processMigrationJob(jobId, {
    config: { tokenEncryptionKey: TEST_KEY, dailyQuotaLimit: 9500 },
    jobsRepo: repo,
    createYouTubeClient: ({ refreshToken }) => {
      assert.equal(refreshToken, 'user_refresh_token');
      return { mockedYt: true };
    },
    createYouTubePlaylist: async (_yt, name) => {
      createdPlaylistCalls += 1;
      assert.equal(name, 'My Playlist');
      return 'PL_CREATED';
    },
    searchVideos: async (query) => {
      if (query.includes('Song A')) {
        return [
          { videoId: 'vid_wrong_len', durationSec: 400 },
          { videoId: 'vid_match_a', durationSec: 182 }
        ];
      }
      if (query.includes('Unknown')) return [];
      if (query.includes('Error Song')) return ['vid_broken'];
      return [];
    },
    insertVideo: async (_yt, playlistId, videoId) => {
      assert.equal(playlistId, 'PL_CREATED');
      if (videoId === 'vid_broken') {
        throw new Error('Video unavailable');
      }
      inserted.push(videoId);
    },
    delayFn: async () => {}
  });

  assert.equal(createdPlaylistCalls, 1);
  assert.equal(repo.job.youtubePlaylistId, 'PL_CREATED');
  assert.equal(repo.job.status, 'completed');
  assert.equal(repo.job.encryptedRefreshToken, null);
  assert.equal(repo.job.insertedCount, 1);
  assert.equal(repo.job.failedCount, 2);
  assert.deepEqual(inserted, ['vid_match_a']);
  assert.deepEqual(
    repo.tracks.map((t) => ({ id: t.id, status: t.status, videoId: t.youtubeVideoId })),
    [
      { id: 1, status: 'inserted', videoId: 'vid_match_a' },
      { id: 2, status: 'skipped_duplicate', videoId: 'vid_match_a' },
      { id: 3, status: 'not_found', videoId: null },
      { id: 4, status: 'failed', videoId: 'vid_broken' }
    ]
  );
});

test('quota helpers detect 403 quotaExceeded and compute PST and PDT midnight PT', () => {
  assert.equal(
    isQuotaExceededError({ code: 403, errors: [{ reason: 'quotaExceeded' }] }),
    true
  );
  assert.equal(
    isQuotaExceededError({ response: { status: 403, data: { error: { errors: [{ reason: 'dailyLimitExceeded' }] } } } }),
    true
  );
  assert.equal(
    isQuotaExceededError({ status: 403, message: 'The request cannot be completed because you have exceeded your quota.' }),
    true
  );
  assert.equal(isQuotaExceededError({ code: 409, message: 'Conflict' }), false);
  assert.equal(isQuotaExceededError({ code: 403, message: 'Forbidden' }), false);

  // PST (-08:00): 2026-01-15T20:00:00Z is 2026-01-15 12:00 PST -> next midnight PT is 2026-01-16T08:00:00Z + 30s
  const pstNext = getNextMidnightPacificDate(new Date('2026-01-15T20:00:00.000Z'));
  assert.equal(pstNext.toISOString(), '2026-01-16T08:00:30.000Z');

  // PDT (-07:00): 2026-07-15T20:00:00Z is 2026-07-15 13:00 PDT -> next midnight PT is 2026-07-16T07:00:00Z + 30s
  const pdtNext = getNextMidnightPacificDate(new Date('2026-07-15T20:00:00.000Z'));
  assert.equal(pdtNext.toISOString(), '2026-07-16T07:00:30.000Z');

  // Late UTC still in same Pacific day: 2026-01-16T03:00:00Z is 2026-01-15 19:00 PST -> next midnight is 2026-01-16T08:00:00Z
  const lateUtcNext = getNextMidnightPacificDate(new Date('2026-01-16T03:00:00.000Z'), 0);
  assert.equal(lateUtcNext.toISOString(), '2026-01-16T08:00:00.000Z');
});

test('processMigrationJob pauses mid-playlist on 403 quotaExceeded and resumes without duplicating', async () => {
  const jobId = '44444444-4444-4444-8444-444444444444';
  const encryptedRefreshToken = encryptToken('user_refresh_token', TEST_KEY);
  const repo = createInMemoryJobsRepo(
    {
      id: jobId,
      youtubeUserId: 'yt_1',
      spotifyPlaylistId: 'sp_1',
      youtubePlaylistId: null,
      playlistName: 'Quota Playlist',
      status: 'queued',
      encryptedRefreshToken,
      totalTracks: 3,
      insertedCount: 0,
      failedCount: 0,
      resumeAfter: null
    },
    [
      { id: 1, jobId, position: 0, artist: 'A1', trackName: 'S1', durationMs: 180000, status: 'pending' },
      { id: 2, jobId, position: 1, artist: 'A2', trackName: 'S2', durationMs: 180000, status: 'pending' },
      { id: 3, jobId, position: 2, artist: 'A3', trackName: 'S3', durationMs: 180000, status: 'pending' }
    ]
  );

  const playlistVideos = new Set();
  const scheduled = [];
  let failSecondWithQuota = true;

  const commonDeps = {
    config: { tokenEncryptionKey: TEST_KEY, dailyQuotaLimit: 9500 },
    jobsRepo: repo,
    migrationQueue: {
      add: async (_name, data, opts) => {
        scheduled.push({ data, opts });
      }
    },
    createYouTubeClient: () => ({}),
    createYouTubePlaylist: async () => 'PL_QUOTA_1',
    listPlaylistVideoIds: async (_yt, playlistId) => {
      assert.equal(playlistId, 'PL_QUOTA_1');
      return new Set(playlistVideos);
    },
    searchVideos: async (q) => {
      if (q.includes('S1')) return ['vid_1'];
      if (q.includes('S2')) return ['vid_2'];
      if (q.includes('S3')) return ['vid_3'];
      return [];
    },
    insertVideo: async (_yt, _playlistId, videoId) => {
      if (videoId === 'vid_2' && failSecondWithQuota) {
        const err = new Error('Quota exceeded');
        err.code = 403;
        err.errors = [{ reason: 'quotaExceeded' }];
        throw err;
      }
      assert.equal(playlistVideos.has(videoId), false, `Duplicate insert attempted for ${videoId}`);
      playlistVideos.add(videoId);
    },
    delayFn: async () => {},
    nowFn: () => new Date('2026-07-15T20:00:00.000Z')
  };

  // First run: inserts track 1, hits 403 on track 2, pauses cleanly
  await processMigrationJob(jobId, commonDeps);

  assert.equal(repo.job.status, 'paused_quota');
  assert.equal(repo.job.youtubePlaylistId, 'PL_QUOTA_1');
  assert.equal(repo.job.resumeAfter.toISOString(), '2026-07-16T07:00:30.000Z');
  assert.equal(repo.job.insertedCount, 1);
  assert.equal(repo.job.failedCount, 0);
  assert.equal(repo.tracks[0].status, 'inserted');
  assert.equal(repo.tracks[1].status, 'pending');
  assert.equal(repo.tracks[2].status, 'pending');
  assert.equal(scheduled.length, 1);
  assert.match(scheduled[0].opts.jobId, /^44444444-4444-4444-8444-444444444444:resume:\d+$/);
  assert.equal(scheduled[0].opts.delay, 11 * 3600 * 1000 + 30 * 1000);

  // Resume run: quota reset, resumes from track 2 without re-inserting track 1
  failSecondWithQuota = false;
  await processMigrationJob(jobId, commonDeps);

  assert.equal(repo.job.status, 'completed');
  assert.equal(repo.job.encryptedRefreshToken, null);
  assert.equal(repo.job.resumeAfter, null);
  assert.equal(repo.job.insertedCount, 3);
  assert.equal(repo.job.failedCount, 0);
  assert.deepEqual([...playlistVideos], ['vid_1', 'vid_2', 'vid_3']);
});

test('@regi_lpf/s2y-query 1.1.0 exports both search and searchDetailed', async () => {
  const s2yQuery = await import('@regi_lpf/s2y-query');
  assert.equal(typeof s2yQuery.search, 'function');
  assert.equal(typeof s2yQuery.searchDetailed, 'function');
  assert.deepEqual(await s2yQuery.searchDetailed(''), []);
});

test('processMigrationJob marks job failed and wipes refresh token on fatal 404 playlist error', async () => {
  const jobId = '55555555-5555-4555-8555-555555555555';
  const encryptedRefreshToken = encryptToken('user_refresh_token', TEST_KEY);
  const repo = createInMemoryJobsRepo(
    {
      id: jobId,
      youtubeUserId: 'yt_1',
      spotifyPlaylistId: 'sp_1',
      youtubePlaylistId: 'PL_MISSING',
      playlistName: 'Missing Playlist',
      status: 'queued',
      encryptedRefreshToken,
      errorMessage: null,
      totalTracks: 1,
      insertedCount: 0,
      failedCount: 0,
      resumeAfter: null
    },
    [{ id: 1, jobId, position: 0, artist: 'A1', trackName: 'S1', durationMs: 180000, status: 'pending' }]
  );

  await assert.rejects(
    () =>
      processMigrationJob(jobId, {
        config: { tokenEncryptionKey: TEST_KEY, dailyQuotaLimit: 9500 },
        jobsRepo: repo,
        createYouTubeClient: () => ({}),
        listPlaylistVideoIds: async () => {
          const err = new Error('Playlist not found');
          err.code = 404;
          throw err;
        },
        delayFn: async () => {}
      }),
    /Playlist not found/
  );

  assert.equal(repo.job.status, 'failed');
  assert.equal(repo.job.errorMessage, 'Playlist not found');
  assert.equal(repo.job.encryptedRefreshToken, null);
  assert.equal(repo.job.resumeAfter, null);
});

test('processMigrationJob aborts remaining tracks and calls failJob on 401 invalid_grant mid-playlist', async () => {
  const jobId = '66666666-6666-4666-8666-666666666666';
  const encryptedRefreshToken = encryptToken('user_refresh_token', TEST_KEY);
  const repo = createInMemoryJobsRepo(
    {
      id: jobId,
      youtubeUserId: 'yt_1',
      spotifyPlaylistId: 'sp_1',
      youtubePlaylistId: null,
      playlistName: 'Revoked Auth',
      status: 'queued',
      encryptedRefreshToken,
      errorMessage: null,
      totalTracks: 3,
      insertedCount: 0,
      failedCount: 0,
      resumeAfter: null
    },
    [
      { id: 1, jobId, position: 0, artist: 'A1', trackName: 'S1', durationMs: 180000, status: 'pending' },
      { id: 2, jobId, position: 1, artist: 'A2', trackName: 'S2', durationMs: 180000, status: 'pending' },
      { id: 3, jobId, position: 2, artist: 'A3', trackName: 'S3', durationMs: 180000, status: 'pending' }
    ]
  );

  let insertCalls = 0;

  await processMigrationJob(jobId, {
    config: { tokenEncryptionKey: TEST_KEY, dailyQuotaLimit: 9500 },
    jobsRepo: repo,
    createYouTubeClient: () => ({}),
    createYouTubePlaylist: async () => 'PL_AUTH',
    searchVideos: async (q) => {
      if (q.includes('S1')) return ['vid_1'];
      if (q.includes('S2')) return ['vid_2'];
      if (q.includes('S3')) return ['vid_3'];
      return [];
    },
    insertVideo: async (_yt, _playlistId, videoId) => {
      insertCalls += 1;
      if (videoId === 'vid_2') {
        const err = new Error('invalid_grant');
        err.code = 401;
        throw err;
      }
    },
    delayFn: async () => {}
  });

  assert.equal(insertCalls, 2);
  assert.equal(repo.job.status, 'failed');
  assert.equal(repo.job.errorMessage, 'YouTube authorization expired or was revoked');
  assert.equal(repo.job.encryptedRefreshToken, null);
  assert.equal(repo.tracks[0].status, 'inserted');
  assert.equal(repo.tracks[1].status, 'pending');
  assert.equal(repo.tracks[2].status, 'pending');
});

test('POST /migrate/spotify-to-youtube rolls back with failJob on enqueue failure and returns 429 on 23505 race', async () => {
  const newJobId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const existingActiveId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const failCalls = [];
  let mode = 'enqueue_error';

  const app = createApp({
    config: {
      frontendUrl: 'https://frontend.example',
      spotifyClientId: 'sid',
      spotifyClientSecret: 'ssec',
      tokenEncryptionKey: TEST_KEY
    },
    jobsRepo: {
      findActiveJobForUser: async () =>
        mode === 'unique_race_lookup' ? { id: existingActiveId, status: 'queued' } : null,
      createJobWithTracks: async () => {
        if (mode === 'unique_race') {
          mode = 'unique_race_lookup';
          const err = new Error('duplicate key value violates unique constraint');
          err.code = '23505';
          throw err;
        }
        return { id: newJobId, status: 'queued' };
      },
      failJob: async (jobId, errorMessage) => {
        failCalls.push({ jobId, errorMessage });
      }
    },
    migrationQueue: {
      add: async () => {
        throw new Error('Redis unavailable');
      }
    },
    createYouTubeClient: () => ({}),
    getAuthenticatedUserId: async () => 'yt_user_1',
    getSpotifyToken: async () => 'sp_tok',
    getSpotifyPlaylistName: async () => 'Test Playlist',
    getSpotifyTracks: async () => [{ artist: 'A', track: 'T', durationMs: 200000 }]
  });

  const server = await startTestServer(app);
  try {
    const enqueueFailRes = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'accessToken=at; refreshToken=rt_secret'
      },
      body: JSON.stringify({
        spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
      })
    });
    assert.equal(enqueueFailRes.status, 500);
    assert.deepEqual(failCalls, [
      { jobId: newJobId, errorMessage: 'Failed to enqueue migration job' }
    ]);

    mode = 'unique_race';
    const raceRes = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'accessToken=at; refreshToken=rt_secret'
      },
      body: JSON.stringify({
        spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
      })
    });
    assert.equal(raceRes.status, 429);
    assert.deepEqual(await raceRes.json(), {
      error: 'Migration already in progress for this user',
      jobId: existingActiveId
    });
  } finally {
    await server.close();
  }
});

test('createQuotaTracker shares daily quota across jobs, pauses proactively, and resets on next Pacific date', async () => {
  assert.equal(getPacificDateKey(new Date('2026-01-16T03:00:00.000Z')), '2026-01-15');
  assert.equal(getPacificDateKey(new Date('2026-07-16T07:00:00.000Z')), '2026-07-16');

  const redisStore = new Map();
  const redisTtls = new Map();
  const mockRedis = {
    async get(key) {
      return redisStore.has(key) ? String(redisStore.get(key)) : null;
    },
    async incrby(key, amount) {
      const next = (redisStore.get(key) || 0) + amount;
      redisStore.set(key, next);
      return next;
    },
    async expire(key, seconds) {
      redisTtls.set(key, seconds);
      return 1;
    }
  };

  let currentNow = new Date('2026-07-15T20:00:00.000Z'); // 2026-07-15 13:00 PDT
  const scheduled = [];
  const insertedVideos = [];

  const job1Id = '77777777-7777-4777-8777-777777777777';
  const repo1 = createInMemoryJobsRepo(
    {
      id: job1Id,
      youtubeUserId: 'yt_1',
      spotifyPlaylistId: 'sp_1',
      youtubePlaylistId: null,
      playlistName: 'Job 1',
      status: 'queued',
      encryptedRefreshToken: encryptToken('rt_1', TEST_KEY),
      totalTracks: 1,
      insertedCount: 0,
      failedCount: 0,
      resumeAfter: null
    },
    [{ id: 1, jobId: job1Id, position: 0, artist: 'A1', trackName: 'S1', durationMs: 180000, status: 'pending' }]
  );

  const job2Id = '88888888-8888-4888-8888-888888888888';
  const repo2 = createInMemoryJobsRepo(
    {
      id: job2Id,
      youtubeUserId: 'yt_2',
      spotifyPlaylistId: 'sp_2',
      youtubePlaylistId: null,
      playlistName: 'Job 2',
      status: 'queued',
      encryptedRefreshToken: encryptToken('rt_2', TEST_KEY),
      totalTracks: 1,
      insertedCount: 0,
      failedCount: 0,
      resumeAfter: null
    },
    [{ id: 2, jobId: job2Id, position: 0, artist: 'A2', trackName: 'S2', durationMs: 180000, status: 'pending' }]
  );

  const makeDeps = (repo) => ({
    config: { tokenEncryptionKey: TEST_KEY, dailyQuotaLimit: 160 },
    jobsRepo: repo,
    redis: mockRedis,
    migrationQueue: {
      add: async (_name, data, opts) => {
        scheduled.push({ data, opts });
      }
    },
    createYouTubeClient: () => ({}),
    createYouTubePlaylist: async () => `PL_${repo.job.id.slice(0, 4)}`,
    listPlaylistVideoIds: async (yt, _playlistId, options) => {
      await options?.onPage?.();
      return new Set(yt.existing || []);
    },
    searchVideos: async (q) => (q.includes('S1') ? ['vid_1'] : ['vid_2']),
    insertVideo: async (_yt, _pl, videoId) => {
      insertedVideos.push(videoId);
    },
    delayFn: async () => {},
    nowFn: () => currentNow
  });

  // Job 1 spends 50 (playlist) + 50 (video) = 100 units
  await processMigrationJob(job1Id, makeDeps(repo1));
  assert.equal(repo1.job.status, 'completed');
  assert.equal(redisStore.get('quota:youtube:2026-07-15'), 100);
  assert.equal(redisTtls.get('quota:youtube:2026-07-15'), 172800);

  // Job 2 spends 50 (playlist -> total 150), then pauses proactively before spending 50 more (200 > 160)
  await processMigrationJob(job2Id, makeDeps(repo2));
  assert.equal(repo2.job.status, 'paused_quota');
  assert.equal(repo2.job.youtubePlaylistId, 'PL_8888');
  assert.equal(repo2.tracks[0].status, 'pending');
  assert.deepEqual(insertedVideos, ['vid_1']);
  assert.equal(redisStore.get('quota:youtube:2026-07-15'), 150);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].data.jobId, job2Id);

  // Advance to next Pacific date (2026-07-16 01:00 PDT = 2026-07-16T08:00:00Z): counter resets
  currentNow = new Date('2026-07-16T08:00:00.000Z');
  const tracker = createQuotaTracker(mockRedis);
  assert.equal(await tracker.getUsed(currentNow), 0);

  await processMigrationJob(job2Id, makeDeps(repo2));
  assert.equal(repo2.job.status, 'completed');
  assert.deepEqual(insertedVideos, ['vid_1', 'vid_2']);
  // 1 (listPlaylistVideoIds onPage) + 50 (insertVideo) = 51
  assert.equal(redisStore.get('quota:youtube:2026-07-16'), 51);

  // Also verify in-memory fallback when redis is null
  const memTracker = createQuotaTracker(null);
  const day1 = new Date('2026-07-15T20:00:00.000Z');
  const day2 = new Date('2026-07-16T08:00:00.000Z');
  assert.equal(await memTracker.canSpend(100, 100, day1), true);
  await memTracker.recordSpend(60, day1);
  assert.equal(await memTracker.getUsed(day1), 60);
  assert.equal(await memTracker.canSpend(50, 100, day1), false);
  assert.equal(await memTracker.canSpend(50, 0, day1), true);
  assert.equal(await memTracker.getUsed(day2), 0);
});
