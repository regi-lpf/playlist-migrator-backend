import crypto from 'node:crypto';
import { encryptToken, decryptToken } from './crypto.js';

export const HANDOFF_TTL_SEC = 60;
export const OAUTH_STATE_TTL_SEC = 600;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const GET_AND_DEL_LUA = "local v=redis.call('GET',KEYS[1]); if v then redis.call('DEL',KEYS[1]) end; return v";
const HANDOFF_CODE_RE = /^[0-9a-f]{64}$/i;
const OAUTH_STATE_RE = /^[0-9a-f]{48}$/i;

/**
 * Create a single-use store for OAuth handoff codes and CSRF state nonces.
 * Uses Redis when provided and falls back to an in-memory TTL map.
 * @param {object | null} [redis]
 * @param {() => number} [nowFn]
 */
export function createHandoffStore(redis = null, nowFn = () => Date.now()) {
  const memoryStore = new Map();

  function pruneExpired() {
    const now = nowFn();
    for (const [key, entry] of memoryStore.entries()) {
      if (now >= entry.expiresAt) {
        memoryStore.delete(key);
      }
    }
  }

  async function setEntry(key, value, ttlSec) {
    if (redis) {
      await redis.set(key, value, 'EX', ttlSec);
      return;
    }
    pruneExpired();
    memoryStore.set(key, { value, expiresAt: nowFn() + ttlSec * 1000 });
  }

  async function consumeEntry(key) {
    if (redis) {
      const value = typeof redis.getdel === 'function'
        ? await redis.getdel(key)
        : await redis.eval(GET_AND_DEL_LUA, 1, key);
      return value ?? null;
    }

    const entry = memoryStore.get(key);
    if (!entry) {
      return null;
    }
    memoryStore.delete(key);
    return nowFn() < entry.expiresAt ? entry.value : null;
  }

  return {
    /**
     * Save an encrypted session token under a single-use 64-hex handoff code.
     * @param {string} sessionToken
     * @param {number} [ttlSec]
     */
    async saveHandoff(sessionToken, ttlSec = HANDOFF_TTL_SEC) {
      const code = crypto.randomBytes(32).toString('hex');
      await setEntry(`oauth:handoff:${code}`, sessionToken, ttlSec);
      return code;
    },

    /**
     * Atomically consume a handoff code and return its stored session token, or null.
     * @param {string} code
     */
    async consumeHandoff(code) {
      if (typeof code !== 'string' || !HANDOFF_CODE_RE.test(code)) {
        return null;
      }
      return consumeEntry(`oauth:handoff:${code}`);
    },

    /**
     * Create and persist a single-use 48-hex OAuth state nonce.
     * @param {number} [ttlSec]
     */
    async createOAuthState(ttlSec = OAUTH_STATE_TTL_SEC) {
      const state = crypto.randomBytes(24).toString('hex');
      await setEntry(`oauth:state:${state}`, '1', ttlSec);
      return state;
    },

    /**
     * Atomically consume and validate an OAuth state nonce.
     * @param {string} state
     */
    async consumeOAuthState(state) {
      if (typeof state !== 'string' || !OAUTH_STATE_RE.test(state)) {
        return false;
      }
      const value = await consumeEntry(`oauth:state:${state}`);
      return value === '1';
    }
  };
}

/**
 * Issue an AES-256-GCM encrypted bearer session token containing Google tokens and expiry.
 * @param {{ accessToken?: string | null, refreshToken: string }} tokens
 * @param {string} rawKey
 * @param {number} [ttlMs]
 * @param {() => number} [nowFn]
 */
export function issueSessionToken(
  { accessToken = null, refreshToken } = {},
  rawKey,
  ttlMs = SESSION_TTL_MS,
  nowFn = () => Date.now()
) {
  if (!refreshToken || typeof refreshToken !== 'string') {
    throw new Error('refreshToken is required to issue a session token');
  }

  const payload = JSON.stringify({
    at: accessToken || null,
    rt: refreshToken,
    exp: nowFn() + ttlMs
  });

  return encryptToken(payload, rawKey);
}

/**
 * Decrypt and validate an AES-256-GCM bearer session token.
 * @param {string} token
 * @param {string} rawKey
 * @param {() => number} [nowFn]
 */
export function verifySessionToken(token, rawKey, nowFn = () => Date.now()) {
  if (typeof token !== 'string' || !token) {
    return null;
  }

  try {
    const plaintext = decryptToken(token, rawKey);
    const parsed = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== 'object' || !parsed.rt || typeof parsed.rt !== 'string') {
      return null;
    }
    if (typeof parsed.exp !== 'number' || nowFn() >= parsed.exp) {
      return null;
    }
    return {
      accessToken: parsed.at || undefined,
      refreshToken: parsed.rt
    };
  } catch {
    return null;
  }
}

/**
 * Extract auth tokens from an Authorization Bearer header (failing closed) or cookies.
 * @param {object} req
 * @param {{ tokenEncryptionKey?: string }} config
 * @param {() => number} [nowFn]
 */
export function extractRequestAuth(req, config, nowFn = () => Date.now()) {
  const authHeader = req?.headers?.authorization;
  const bearerMatch = typeof authHeader === 'string'
    ? authHeader.match(/^Bearer\s+(\S+)$/i)
    : null;

  if (bearerMatch) {
    return verifySessionToken(bearerMatch[1], config?.tokenEncryptionKey, nowFn);
  }

  if (req?.cookies?.refreshToken || req?.cookies?.accessToken) {
    return {
      accessToken: req.cookies.accessToken || undefined,
      refreshToken: req.cookies.refreshToken || undefined
    };
  }

  return null;
}
