import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getEnvConfig, validateEnv } from '../src/config/env.js';
import {
  parseSpotifyPlaylistId,
  getSpotifyPlaylist
} from '../src/services/spotify.js';
import {
  parseYouTubePlaylistId,
  sanitizePlaylistTitle,
  createYouTubePlaylist,
  insertVideo
} from '../src/services/youtube.js';
import { createApp, createShutdownHandler } from '../server.js';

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

test('validateEnv throws listing all missing keys and passes when all required vars exist', () => {
  assert.throws(
    () => validateEnv({ GOOGLE_CLIENT_ID: 'gid' }),
    /Missing required environment variables: GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, DATABASE_URL, REDIS_URL, TOKEN_ENCRYPTION_KEY/
  );

  assert.doesNotThrow(() =>
    validateEnv({
      GOOGLE_CLIENT_ID: 'gid',
      GOOGLE_CLIENT_SECRET: 'gsec',
      GOOGLE_REDIRECT_URI: 'http://localhost:3000/oauth2callback',
      DATABASE_URL: 'postgresql://s2y:s2y_dev_password@localhost:5432/s2y',
      REDIS_URL: 'redis://localhost:6379',
      TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    })
  );
});

test('getEnvConfig returns defaults and overrides', () => {
  const defaults = getEnvConfig({});
  assert.equal(defaults.port, 3000);
  assert.equal(defaults.frontendUrl, 'https://regi-lpf-s2y.vercel.app');
  assert.equal(defaults.runWorker, true);
  assert.equal(defaults.dailyQuotaLimit, 9500);

  const custom = getEnvConfig({
    PORT: '8080',
    FRONTEND_URL: 'http://localhost:5173',
    GOOGLE_CLIENT_ID: 'gid',
    GOOGLE_CLIENT_SECRET: 'gsec',
    GOOGLE_REDIRECT_URI: 'http://localhost:8080/oauth2callback',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    REDIS_URL: 'rediss://default:pass@upstash.io:6379',
    TOKEN_ENCRYPTION_KEY: 'secret-key',
    RUN_WORKER: 'false',
    YOUTUBE_DAILY_QUOTA_LIMIT: '8000'
  });
  assert.equal(custom.port, 8080);
  assert.equal(custom.frontendUrl, 'http://localhost:5173');
  assert.equal('spotifyClientId' in custom, false);
  assert.equal('spotifyClientSecret' in custom, false);
  assert.equal(custom.databaseUrl, 'postgresql://user:pass@localhost:5432/db');
  assert.equal(custom.redisUrl, 'rediss://default:pass@upstash.io:6379');
  assert.equal(custom.tokenEncryptionKey, 'secret-key');
  assert.equal(custom.runWorker, false);
  assert.equal(custom.dailyQuotaLimit, 8000);
});

test('spotify service parses IDs and extracts playlist name and tracks from __NEXT_DATA__ embed HTML', async () => {
  assert.equal(
    parseSpotifyPlaylistId('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'),
    '37i9dQZF1DXcBWIGoYBM5M'
  );
  assert.equal(
    parseSpotifyPlaylistId('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc'),
    '37i9dQZF1DXcBWIGoYBM5M'
  );
  assert.equal(
    parseSpotifyPlaylistId('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'),
    '37i9dQZF1DXcBWIGoYBM5M'
  );
  assert.equal(parseSpotifyPlaylistId('https://open.spotify.com/album/123'), null);

  const nextData = {
    props: {
      pageProps: {
        state: {
          data: {
            entity: {
              name: 'Roadtrip Mix',
              trackList: [
                { title: 'Song A', subtitle: 'Artist A', duration: 180000 },
                { title: 'Song B', subtitle: 'Artist B', duration: null }
              ]
            }
          }
        }
      }
    }
  };
  const embedHtml = `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;

  const playlist = await getSpotifyPlaylist('37i9dQZF1DXcBWIGoYBM5M', {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => embedHtml
    })
  });

  assert.deepEqual(playlist, {
    name: 'Roadtrip Mix',
    tracks: [
      { track: 'Song A', artist: 'Artist A', durationMs: 180000 },
      { track: 'Song B', artist: 'Artist B', durationMs: null }
    ]
  });
});

test('youtube service parses playlist IDs and retries 409 errors only', async () => {
  assert.equal(
    parseYouTubePlaylistId('https://www.youtube.com/playlist?list=PL_abc-123'),
    'PL_abc-123'
  );
  assert.equal(parseYouTubePlaylistId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);

  let attempts = 0;
  let delayedMs = [];
  const mockYoutube = {
    playlistItems: {
      insert: async () => {
        attempts++;
        if (attempts < 3) {
          const err = new Error('Conflict');
          err.code = 409;
          throw err;
        }
      }
    }
  };

  await insertVideo(mockYoutube, 'PL1', 'VID1', 5, async (ms) => {
    delayedMs.push(ms);
  });
  assert.equal(attempts, 3);
  assert.deepEqual(delayedMs, [1000, 1000]);

  const fatalYoutube = {
    playlistItems: {
      insert: async () => {
        const err = new Error('Quota Exceeded');
        err.code = 403;
        throw err;
      }
    }
  };
  await assert.rejects(() => insertVideo(fatalYoutube, 'PL1', 'VID1', 5, async () => { }), /Quota Exceeded/);
});

test('sanitizePlaylistTitle cleans titles and createYouTubePlaylist applies it; insertVideo retries 503 and response.status 409', async () => {
  assert.equal(sanitizePlaylistTitle('<3 Mix >'), '3 Mix');
  assert.equal(sanitizePlaylistTitle(''), 'Migrated Spotify Playlist');
  assert.equal(sanitizePlaylistTitle('  <>\r\n\t '), 'Migrated Spotify Playlist');
  assert.equal(sanitizePlaylistTitle('Road\r\n\tTrip'), 'Road Trip');

  const longTitle = 'x'.repeat(180);
  const sanitizedLong = sanitizePlaylistTitle(longTitle);
  assert.equal(sanitizedLong.length, 150);
  assert.equal(sanitizedLong, 'x'.repeat(150));

  let capturedTitle = null;
  const createdId = await createYouTubePlaylist(
    {
      playlists: {
        insert: async ({ requestBody }) => {
          capturedTitle = requestBody.snippet.title;
          return { data: { id: 'PL_SANITIZED' } };
        }
      }
    },
    '<3 Mix >'
  );
  assert.equal(createdId, 'PL_SANITIZED');
  assert.equal(capturedTitle, '3 Mix');

  let attempts = 0;
  const retryDelays = [];
  await insertVideo(
    {
      playlistItems: {
        insert: async () => {
          attempts += 1;
          if (attempts === 1) {
            const err = new Error('Service Unavailable');
            err.status = 503;
            throw err;
          }
          if (attempts === 2) {
            const err = new Error('Conflict');
            err.response = { status: 409 };
            throw err;
          }
        }
      }
    },
    'PL1',
    'VID1',
    5,
    async (ms) => {
      retryDelays.push(ms);
    }
  );
  assert.equal(attempts, 3);
  assert.deepEqual(retryDelays, [1000, 1000]);
});

test('auth routes handle check-auth and oauth2callback safely', async () => {
  const app = createApp({
    config: {
      port: 0,
      frontendUrl: 'https://frontend.example',
      tokenEncryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    },
    createOAuthClientFn: () => ({
      getToken: async (code) => {
        assert.equal(code, 'auth_code_123');
        return { tokens: { access_token: 'yt_access', refresh_token: 'yt_refresh' } };
      }
    }),
    generateYouTubeAuthUrlFn: (_client, state) =>
      `https://accounts.google.example/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`
  });

  const server = await startTestServer(app);
  try {
    const unauth = await fetch(`${server.baseUrl}/check-auth`);
    assert.equal(unauth.status, 401);

    const accessOnly = await fetch(`${server.baseUrl}/check-auth`, {
      headers: { Cookie: 'accessToken=abc' }
    });
    assert.equal(accessOnly.status, 401);

    const authed = await fetch(`${server.baseUrl}/check-auth`, {
      headers: { Cookie: 'refreshToken=rt_123' }
    });
    assert.equal(authed.status, 200);

    const missingCode = await fetch(`${server.baseUrl}/oauth2callback`);
    assert.equal(missingCode.status, 400);

    const missingState = await fetch(`${server.baseUrl}/oauth2callback?code=auth_code_123`);
    assert.equal(missingState.status, 400);

    const authStartRes = await fetch(`${server.baseUrl}/auth/youtube`, {
      redirect: 'manual'
    });
    assert.equal(authStartRes.status, 302);
    const authUrl = new URL(authStartRes.headers.get('location'));
    const state = authUrl.searchParams.get('state');
    assert.ok(state && state.length > 0);

    const callbackRes = await fetch(
      `${server.baseUrl}/oauth2callback?code=auth_code_123&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    assert.equal(callbackRes.status, 302);
    assert.match(
      callbackRes.headers.get('location'),
      /^https:\/\/frontend\.example\/youtube-auth-success\.html#code=[0-9a-f]{64}$/
    );
    const setCookie = callbackRes.headers.getSetCookie?.() || [callbackRes.headers.get('set-cookie')];
    const joinedCookies = setCookie.join('; ');
    assert.match(joinedCookies, /accessToken=yt_access/);
    assert.match(joinedCookies, /refreshToken=yt_refresh/);
    assert.match(joinedCookies, /HttpOnly/i);

    const replayState = await fetch(
      `${server.baseUrl}/oauth2callback?code=auth_code_123&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    assert.equal(replayState.status, 400);
  } finally {
    await server.close();
  }
});

test('migrate route validates URLs and enqueues async migration job returning 202', async () => {
  const createdJobs = [];
  const enqueuedJobs = [];

  const app = createApp({
    config: {
      port: 0,
      frontendUrl: 'https://frontend.example',
      tokenEncryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    },
    jobsRepo: {
      findActiveJobForUser: async () => null,
      createJobWithTracks: async (payload) => {
        createdJobs.push(payload);
        return { id: '11111111-1111-4111-8111-111111111111', status: 'queued' };
      }
    },
    migrationQueue: {
      add: async (name, data, opts) => {
        enqueuedJobs.push({ name, data, opts });
      }
    },
    createYouTubeClient: () => ({ mocked: true }),
    getAuthenticatedUserId: async () => 'channel_1',
    getSpotifyPlaylist: async () => ({
      name: 'My Migrated Playlist',
      tracks: [
        { artist: 'Artist 1', track: 'Track 1', durationMs: 120000 },
        { artist: 'Missing', track: 'Song', durationMs: 100000 }
      ]
    })
  });

  const server = await startTestServer(app);
  try {
    const invalidRes = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'accessToken=at; refreshToken=rt'
      },
      body: JSON.stringify({ spotifyUrl: 'https://example.com/not-a-playlist' })
    });
    assert.equal(invalidRes.status, 400);
    assert.equal(createdJobs.length, 0);

    const okRes = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'accessToken=at; refreshToken=rt'
      },
      body: JSON.stringify({ spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' })
    });
    assert.equal(okRes.status, 202);
    const body = await okRes.json();
    assert.deepEqual(body, {
      jobId: '11111111-1111-4111-8111-111111111111',
      status: 'queued',
      totalTracks: 2
    });
    assert.equal(createdJobs.length, 1);
    assert.equal(createdJobs[0].playlistName, 'My Migrated Playlist');
    assert.notEqual(createdJobs[0].encryptedRefreshToken, 'rt');
    assert.equal(enqueuedJobs.length, 1);
    assert.equal(enqueuedJobs[0].data.jobId, '11111111-1111-4111-8111-111111111111');
  } finally {
    await server.close();
  }
});

test('spotify service propagates 502 and 404 statuses without SyntaxError on non-JSON responses', async () => {
  const nonJsonErrorFetch = (status) => async () => ({
    ok: false,
    status,
    text: async () => `<html>Error ${status}</html>`,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    }
  });

  await assert.rejects(
    () => getSpotifyPlaylist('37i9dQZF1DXcBWIGoYBM5M', { fetchImpl: nonJsonErrorFetch(502) }),
    (err) => err.status === 502 && !(err instanceof SyntaxError)
  );

  await assert.rejects(
    () => getSpotifyPlaylist('37i9dQZF1DXcBWIGoYBM5M', { fetchImpl: nonJsonErrorFetch(404) }),
    (err) => err.status === 404 && !(err instanceof SyntaxError)
  );
});

test('migrate route maps YouTube auth, Spotify 404/403/429/422, and sanitizes unexpected DB 500 errors', async () => {
  const baseConfig = {
    port: 0,
    frontendUrl: 'https://frontend.example',
    tokenEncryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  };

  const makeRequest = async (deps) => {
    const app = createApp({
      config: baseConfig,
      createYouTubeClient: () => ({ mocked: true }),
      jobsRepo: {
        findActiveJobForUser: async () => null,
        createJobWithTracks: async () => ({ id: 'job-1', status: 'queued' })
      },
      migrationQueue: { add: async () => {} },
      getAuthenticatedUserId: async () => 'channel_1',
      getSpotifyPlaylist: async () => ({
        name: 'Playlist',
        tracks: [{ track: 'T1', artist: 'A1', durationMs: 1000 }]
      }),
      ...deps
    });
    const server = await startTestServer(app);
    try {
      const res = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'accessToken=at; refreshToken=rt'
        },
        body: JSON.stringify({
          spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
        })
      });
      return { status: res.status, body: await res.json() };
    } finally {
      await server.close();
    }
  };

  const authExpired = await makeRequest({
    getAuthenticatedUserId: async () => {
      const err = new Error('invalid_grant');
      err.status = 401;
      throw err;
    }
  });
  assert.equal(authExpired.status, 401);
  assert.deepEqual(authExpired.body, {
    error: 'YouTube authentication expired or invalid. Please sign in again.'
  });

  const youtubeUpstream = await makeRequest({
    getAuthenticatedUserId: async () => {
      throw new Error('ECONNRESET');
    }
  });
  assert.equal(youtubeUpstream.status, 502);
  assert.deepEqual(youtubeUpstream.body, { error: 'Could not verify YouTube channel' });

  const spotifyMissing = await makeRequest({
    getSpotifyPlaylist: async () => {
      const err = new Error('Not found');
      err.status = 404;
      throw err;
    }
  });
  assert.equal(spotifyMissing.status, 404);
  assert.deepEqual(spotifyMissing.body, { error: 'Spotify playlist not found or is private' });

  const spotifyPrivate = await makeRequest({
    getSpotifyPlaylist: async () => {
      const err = new Error('Forbidden');
      err.status = 403;
      throw err;
    }
  });
  assert.equal(spotifyPrivate.status, 404);
  assert.deepEqual(spotifyPrivate.body, { error: 'Spotify playlist not found or is private' });

  const spotifyRateLimit = await makeRequest({
    getSpotifyPlaylist: async () => {
      const err = new Error('Too Many Requests');
      err.status = 429;
      throw err;
    }
  });
  assert.equal(spotifyRateLimit.status, 503);
  assert.deepEqual(spotifyRateLimit.body, {
    error: 'Spotify rate limit reached. Please retry shortly.'
  });

  let createJobCalled = false;
  const emptyPlaylist = await makeRequest({
    getSpotifyPlaylist: async () => ({ name: 'Empty', tracks: [] }),
    jobsRepo: {
      findActiveJobForUser: async () => null,
      createJobWithTracks: async () => {
        createJobCalled = true;
        return { id: 'job-empty', status: 'queued' };
      }
    }
  });
  assert.equal(emptyPlaylist.status, 422);
  assert.deepEqual(emptyPlaylist.body, {
    error: 'Spotify playlist has no playable tracks to migrate'
  });
  assert.equal(createJobCalled, false);

  const dbFailure = await makeRequest({
    jobsRepo: {
      findActiveJobForUser: async () => null,
      createJobWithTracks: async () => {
        throw new Error('relation "migration_jobs" password authentication failed');
      }
    }
  });
  assert.equal(dbFailure.status, 500);
  assert.deepEqual(dbFailure.body, { error: 'Failed to enqueue playlist migration' });
});

test('createShutdownHandler closes server, worker, queue, redis connections, and pool idempotently', async () => {
  const calls = [];
  const server = {
    close(cb) {
      calls.push('server');
      cb();
    }
  };
  const worker = {
    close: async () => {
      calls.push('worker');
    }
  };
  const migrationQueue = {
    close: async () => {
      calls.push('queue');
    }
  };
  const redis1 = {
    quit: async () => {
      calls.push('redis1');
    }
  };
  const redis2 = {
    quit: async () => {
      calls.push('redis2');
    }
  };
  const pool = {
    end: async () => {
      calls.push('pool');
    }
  };

  const shutdown = createShutdownHandler({
    server,
    worker,
    migrationQueue,
    redisConnections: [redis1, redis2],
    pool
  });

  await shutdown('SIGTERM');
  await shutdown('SIGINT');

  assert.deepEqual(calls, ['server', 'worker', 'queue', 'redis1', 'redis2', 'pool']);
});
