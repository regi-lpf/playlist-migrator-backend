import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';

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

function createMockMigrateDeps({ createdJobs = [], enqueuedJobs = [] } = {}) {
  return {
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
    getSpotifyToken: async () => 'sp_tok',
    getSpotifyPlaylistName: async () => 'Bearer Mix',
    getSpotifyTracks: async () => [{ artist: 'Artist 1', track: 'Track 1', durationMs: 120000 }]
  };
}

test('zero-cookie cross-site handoff and Bearer auth flow works end-to-end', async () => {
  const createdJobs = [];
  const enqueuedJobs = [];
  const youtubeClientCalls = [];

  const app = createApp({
    config: {
      port: 0,
      frontendUrl: 'https://regi-lpf-s2y.vercel.app',
      spotifyClientId: 'sid',
      spotifyClientSecret: 'ssec',
      tokenEncryptionKey: TEST_KEY
    },
    createOAuthClientFn: () => ({
      getToken: async (code) => {
        assert.equal(code, 'google_code_abc');
        return { tokens: { access_token: 'yt_at_1', refresh_token: 'yt_rt_1' } };
      }
    }),
    generateYouTubeAuthUrlFn: (_client, state) =>
      `https://accounts.google.example/auth?state=${encodeURIComponent(state)}`,
    ...createMockMigrateDeps({ createdJobs, enqueuedJobs }),
    createYouTubeClient: (tokens) => {
      youtubeClientCalls.push(tokens);
      return { mocked: true };
    }
  });

  const server = await startTestServer(app);
  try {
    const startRes = await fetch(`${server.baseUrl}/auth/youtube`, { redirect: 'manual' });
    assert.equal(startRes.status, 302);
    const state = new URL(startRes.headers.get('location')).searchParams.get('state');
    assert.ok(state);

    const callbackRes = await fetch(
      `${server.baseUrl}/oauth2callback?code=google_code_abc&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    assert.equal(callbackRes.status, 302);
    const redirectLocation = callbackRes.headers.get('location');
    const hashPrefix = 'https://regi-lpf-s2y.vercel.app/youtube-auth-success.html#code=';
    assert.ok(redirectLocation.startsWith(hashPrefix));
    const handoffCode = decodeURIComponent(redirectLocation.slice(hashPrefix.length));
    assert.match(handoffCode, /^[0-9a-f]{64}$/);

    const exchangeRes = await fetch(`${server.baseUrl}/auth/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: handoffCode })
    });
    assert.equal(exchangeRes.status, 200);
    assert.equal(exchangeRes.headers.get('cache-control'), 'no-store');
    const { sessionToken } = await exchangeRes.json();
    assert.ok(typeof sessionToken === 'string' && sessionToken.length > 0);

    const replayRes = await fetch(`${server.baseUrl}/auth/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: handoffCode })
    });
    assert.equal(replayRes.status, 401);
    assert.equal(replayRes.headers.get('cache-control'), 'no-store');

    const checkAuthRes = await fetch(`${server.baseUrl}/check-auth`, {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    assert.equal(checkAuthRes.status, 200);

    const migrateRes = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({ spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' })
    });
    assert.equal(migrateRes.status, 202);
    assert.equal(createdJobs.length, 1);
    assert.equal(enqueuedJobs.length, 1);
    assert.deepEqual(youtubeClientCalls, [{ accessToken: 'yt_at_1', refreshToken: 'yt_rt_1' }]);
  } finally {
    await server.close();
  }
});

test('cookie attributes adapt between plain-HTTP local dev and TLS proxy HTTPS production', async () => {
  const localApp = createApp({
    config: {
      port: 0,
      frontendUrl: 'http://127.0.0.1:5500',
      spotifyClientId: 'sid',
      spotifyClientSecret: 'ssec',
      tokenEncryptionKey: TEST_KEY
    },
    createOAuthClientFn: () => ({
      getToken: async () => ({ tokens: { access_token: 'at_dev', refresh_token: 'rt_dev' } })
    }),
    generateYouTubeAuthUrlFn: (_client, state) => `https://accounts.google.example/auth?state=${state}`
  });

  const localServer = await startTestServer(localApp);
  try {
    const startRes = await fetch(`${localServer.baseUrl}/auth/youtube`, { redirect: 'manual' });
    const state = new URL(startRes.headers.get('location')).searchParams.get('state');
    const cbRes = await fetch(
      `${localServer.baseUrl}/oauth2callback?code=code_dev&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    assert.equal(cbRes.status, 302);
    const setCookies = cbRes.headers.getSetCookie?.() || [cbRes.headers.get('set-cookie')];
    const joined = setCookies.join('; ');
    assert.match(joined, /HttpOnly/i);
    assert.match(joined, /SameSite=Lax/i);
    assert.doesNotMatch(joined, /;\s*Secure/i);
  } finally {
    await localServer.close();
  }

  const prodApp = createApp({
    config: {
      port: 0,
      frontendUrl: 'https://regi-lpf-s2y.vercel.app',
      spotifyClientId: 'sid',
      spotifyClientSecret: 'ssec',
      tokenEncryptionKey: TEST_KEY
    },
    createOAuthClientFn: () => ({
      getToken: async () => ({ tokens: { access_token: 'at_prod', refresh_token: 'rt_prod' } })
    }),
    generateYouTubeAuthUrlFn: (_client, state) => `https://accounts.google.example/auth?state=${state}`
  });

  const prodServer = await startTestServer(prodApp);
  try {
    const startRes = await fetch(`${prodServer.baseUrl}/auth/youtube`, { redirect: 'manual' });
    const state = new URL(startRes.headers.get('location')).searchParams.get('state');
    const cbRes = await fetch(
      `${prodServer.baseUrl}/oauth2callback?code=code_prod&state=${encodeURIComponent(state)}`,
      {
        redirect: 'manual',
        headers: { 'X-Forwarded-Proto': 'https' }
      }
    );
    assert.equal(cbRes.status, 302);
    const setCookies = cbRes.headers.getSetCookie?.() || [cbRes.headers.get('set-cookie')];
    const joined = setCookies.join('; ');
    assert.match(joined, /HttpOnly/i);
    assert.match(joined, /SameSite=None/i);
    assert.match(joined, /Secure/i);
  } finally {
    await prodServer.close();
  }
});

test('cookie-only refresh-token session passes check-auth and migrate without accessToken', async () => {
  const youtubeClientCalls = [];
  const app = createApp({
    config: {
      port: 0,
      frontendUrl: 'https://frontend.example',
      spotifyClientId: 'sid',
      spotifyClientSecret: 'ssec',
      tokenEncryptionKey: TEST_KEY
    },
    ...createMockMigrateDeps(),
    createYouTubeClient: (tokens) => {
      youtubeClientCalls.push(tokens);
      return { mocked: true };
    }
  });

  const server = await startTestServer(app);
  try {
    const checkRes = await fetch(`${server.baseUrl}/check-auth`, {
      headers: { Cookie: 'refreshToken=rt_only' }
    });
    assert.equal(checkRes.status, 200);

    const migrateRes = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'refreshToken=rt_only'
      },
      body: JSON.stringify({ spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' })
    });
    assert.equal(migrateRes.status, 202);
    assert.deepEqual(youtubeClientCalls, [{ accessToken: undefined, refreshToken: 'rt_only' }]);

    const unauthMigrate = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spotifyUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' })
    });
    assert.equal(unauthMigrate.status, 401);

    const missingUrlMigrate = await fetch(`${server.baseUrl}/migrate/spotify-to-youtube`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'refreshToken=rt_only'
      },
      body: JSON.stringify({})
    });
    assert.equal(missingUrlMigrate.status, 400);
  } finally {
    await server.close();
  }
});

test('oauth2callback returns 400 when Google OAuth does not return refresh_token', async () => {
  const app = createApp({
    config: {
      port: 0,
      frontendUrl: 'https://frontend.example',
      spotifyClientId: 'sid',
      spotifyClientSecret: 'ssec',
      tokenEncryptionKey: TEST_KEY
    },
    createOAuthClientFn: () => ({
      getToken: async () => ({ tokens: { access_token: 'only_at' } })
    }),
    generateYouTubeAuthUrlFn: (_client, state) => `https://accounts.google.example/auth?state=${state}`
  });

  const server = await startTestServer(app);
  try {
    const startRes = await fetch(`${server.baseUrl}/auth/youtube`, { redirect: 'manual' });
    const state = new URL(startRes.headers.get('location')).searchParams.get('state');
    const cbRes = await fetch(
      `${server.baseUrl}/oauth2callback?code=code_no_rt&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' }
    );
    assert.equal(cbRes.status, 400);
    const body = await cbRes.json();
    assert.match(body.error, /refresh token/i);
  } finally {
    await server.close();
  }
});
