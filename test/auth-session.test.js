import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { getEnvConfig } from '../src/config/env.js';
import { createApp } from '../server.js';
import {
  HANDOFF_TTL_SEC,
  OAUTH_STATE_TTL_SEC,
  SESSION_TTL_MS,
  createHandoffStore,
  issueSessionToken,
  verifySessionToken,
  extractRequestAuth
} from '../src/services/authSession.js';

const TEST_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

describe('getEnvConfig origin normalization', () => {
  it('strips trailing slashes, parses comma-separated FRONTEND_URL, and pairs localhost/127.0.0.1', () => {
    const config = getEnvConfig({
      FRONTEND_URL: 'https://app.example.com///, http://localhost:5173/, http://127.0.0.1:4173/',
      PORT: '4000'
    });

    assert.equal(config.port, 4000);
    assert.equal(config.frontendUrl, 'https://app.example.com');
    assert.deepEqual(config.allowedOrigins, [
      'https://app.example.com',
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:4173',
      'http://localhost:4173'
    ]);
  });

  it('deduplicates when both localhost and 127.0.0.1 are provided', () => {
    const config = getEnvConfig({
      FRONTEND_URL: 'http://localhost:5173/, http://127.0.0.1:5173/'
    });

    assert.equal(config.frontendUrl, 'http://localhost:5173');
    assert.deepEqual(config.allowedOrigins, [
      'http://localhost:5173',
      'http://127.0.0.1:5173'
    ]);
  });

  it('falls back to default production URL when FRONTEND_URL is empty or whitespace', () => {
    const config = getEnvConfig({ FRONTEND_URL: ' , /// ' });
    assert.equal(config.frontendUrl, 'https://regi-lpf-s2y.vercel.app');
    assert.deepEqual(config.allowedOrigins, ['https://regi-lpf-s2y.vercel.app']);
  });
});

describe('createApp proxy, powered-by, and CORS hardening', () => {
  it('sets trust proxy = 1, disables x-powered-by, and enforces allowedOrigins CORS', async () => {
    const config = getEnvConfig({
      FRONTEND_URL: 'https://regi-lpf-s2y.vercel.app/, http://localhost:5173/'
    });
    const app = createApp({ config });

    assert.equal(app.get('trust proxy'), 1);
    assert.equal(app.get('x-powered-by'), false);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      const allowedRes = await fetch(`${baseUrl}/health`, {
        headers: { Origin: 'http://127.0.0.1:5173' }
      });
      assert.equal(allowedRes.headers.get('x-powered-by'), null);
      assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173');
      assert.equal(allowedRes.headers.get('access-control-allow-credentials'), 'true');

      const prodRes = await fetch(`${baseUrl}/health`, {
        headers: { Origin: 'https://regi-lpf-s2y.vercel.app' }
      });
      assert.equal(prodRes.headers.get('access-control-allow-origin'), 'https://regi-lpf-s2y.vercel.app');

      const deniedRes = await fetch(`${baseUrl}/health`, {
        headers: { Origin: 'https://evil.example.com' }
      });
      assert.equal(deniedRes.headers.get('access-control-allow-origin'), null);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('createHandoffStore', () => {
  it('supports single-use handoff and OAuth state with mock Redis (set/getdel)', async () => {
    const data = new Map();
    const calls = [];
    const mockRedis = {
      async set(key, value, mode, ttl) {
        calls.push(['set', key, mode, ttl]);
        data.set(key, value);
        return 'OK';
      },
      async getdel(key) {
        calls.push(['getdel', key]);
        const value = data.has(key) ? data.get(key) : null;
        data.delete(key);
        return value;
      }
    };

    const store = createHandoffStore(mockRedis);

    const code = await store.saveHandoff('encrypted-session-token');
    assert.match(code, /^[0-9a-f]{64}$/);
    assert.deepEqual(calls[0], ['set', `oauth:handoff:${code}`, 'EX', HANDOFF_TTL_SEC]);

    assert.equal(await store.consumeHandoff(code), 'encrypted-session-token');
    assert.equal(await store.consumeHandoff(code), null);
    assert.equal(await store.consumeHandoff('not-a-valid-code'), null);

    const state = await store.createOAuthState();
    assert.match(state, /^[0-9a-f]{48}$/);
    assert.deepEqual(calls[3], ['set', `oauth:state:${state}`, 'EX', OAUTH_STATE_TTL_SEC]);

    assert.equal(await store.consumeOAuthState(state), true);
    assert.equal(await store.consumeOAuthState(state), false);
    assert.equal(await store.consumeOAuthState('bad-state'), false);
  });

  it('uses Lua eval fallback when Redis lacks getdel', async () => {
    const data = new Map();
    const mockRedisNoGetdel = {
      async set(key, value) {
        data.set(key, value);
        return 'OK';
      },
      async eval(_script, numKeys, key) {
        assert.equal(numKeys, 1);
        const value = data.has(key) ? data.get(key) : null;
        data.delete(key);
        return value;
      }
    };

    const store = createHandoffStore(mockRedisNoGetdel);
    const code = await store.saveHandoff('token-via-lua');
    assert.equal(await store.consumeHandoff(code), 'token-via-lua');
    assert.equal(await store.consumeHandoff(code), null);
  });

  it('enforces single-use, TTL expiry, and validation in in-memory fallback', async () => {
    let now = 1_000_000;
    const store = createHandoffStore(null, () => now);

    const code1 = await store.saveHandoff('session-1', 60);
    assert.equal(await store.consumeHandoff(code1), 'session-1');
    assert.equal(await store.consumeHandoff(code1), null);

    const code2 = await store.saveHandoff('session-2', 60);
    now += 60_000;
    assert.equal(await store.consumeHandoff(code2), null);

    assert.equal(await store.consumeHandoff('short'), null);

    const state1 = await store.createOAuthState(10);
    assert.equal(await store.consumeOAuthState(state1), true);
    assert.equal(await store.consumeOAuthState(state1), false);

    const state2 = await store.createOAuthState(10);
    now += 10_000;
    assert.equal(await store.consumeOAuthState(state2), false);
  });
});

describe('session tokens and extractRequestAuth', () => {
  it('issues, verifies, and expires AES-256-GCM session tokens', () => {
    let now = 5_000_000;
    assert.throws(() => issueSessionToken({ accessToken: 'at' }, TEST_ENCRYPTION_KEY));

    const token = issueSessionToken(
      { accessToken: 'access-123', refreshToken: 'refresh-456' },
      TEST_ENCRYPTION_KEY,
      SESSION_TTL_MS,
      () => now
    );

    assert.deepEqual(
      verifySessionToken(token, TEST_ENCRYPTION_KEY, () => now + 1000),
      { accessToken: 'access-123', refreshToken: 'refresh-456' }
    );

    // Tampered token returns null
    const parts = token.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2].slice(0, -2)}AA`;
    assert.equal(verifySessionToken(tampered, TEST_ENCRYPTION_KEY, () => now), null);

    // Wrong key returns null
    const otherKey = crypto.randomBytes(32).toString('hex');
    assert.equal(verifySessionToken(token, otherKey, () => now), null);

    // Expired token returns null
    assert.equal(verifySessionToken(token, TEST_ENCRYPTION_KEY, () => now + SESSION_TTL_MS), null);
  });

  it('extracts valid Bearer token, fails closed on bad Bearer even with cookies, and falls back to cookies when Bearer absent', () => {
    let now = 10_000;
    const config = { tokenEncryptionKey: TEST_ENCRYPTION_KEY };
    const validToken = issueSessionToken(
      { accessToken: 'bearer-at', refreshToken: 'bearer-rt' },
      TEST_ENCRYPTION_KEY,
      60_000,
      () => now
    );

    const bearerReq = {
      headers: { authorization: `Bearer ${validToken}` },
      cookies: { accessToken: 'cookie-at', refreshToken: 'cookie-rt' }
    };
    assert.deepEqual(
      extractRequestAuth(bearerReq, config, () => now),
      { accessToken: 'bearer-at', refreshToken: 'bearer-rt' }
    );

    // Tampered Bearer must NOT fall back to cookies
    const badBearerReq = {
      headers: { authorization: 'Bearer invalid.tampered.token' },
      cookies: { accessToken: 'cookie-at', refreshToken: 'cookie-rt' }
    };
    assert.equal(extractRequestAuth(badBearerReq, config, () => now), null);

    // Expired Bearer must NOT fall back to cookies
    assert.equal(extractRequestAuth(bearerReq, config, () => now + 60_000), null);

    // Cookie fallback when Authorization header is absent
    const cookieOnlyReq = {
      headers: {},
      cookies: { accessToken: 'cookie-at', refreshToken: 'cookie-rt' }
    };
    assert.deepEqual(
      extractRequestAuth(cookieOnlyReq, config, () => now),
      { accessToken: 'cookie-at', refreshToken: 'cookie-rt' }
    );

    // No auth
    assert.equal(extractRequestAuth({ headers: {}, cookies: {} }, config, () => now), null);
  });
});
