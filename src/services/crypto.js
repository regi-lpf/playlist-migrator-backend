import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const HEX_KEY_REGEX = /^[0-9a-fA-F]{64}$/;
const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Parse a 32-byte encryption key from a 64-char hex or 32-byte base64 string.
 * @param {string} rawKey
 * @returns {Buffer}
 */
function parseEncryptionKey(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    throw new Error('TOKEN_ENCRYPTION_KEY must be a non-empty string');
  }

  const trimmed = rawKey.trim();
  if (HEX_KEY_REGEX.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  if (BASE64_REGEX.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === KEY_LENGTH) {
      return buf;
    }
  }

  throw new Error('TOKEN_ENCRYPTION_KEY must be a 64-char hex or 32-byte base64 string');
}

/**
 * Encrypt a plaintext token using AES-256-GCM with a random 12-byte IV and 16-byte auth tag.
 * @param {string} plainText
 * @param {string} rawKey
 * @returns {string}
 */
export function encryptToken(plainText, rawKey) {
  if (typeof plainText !== 'string' || plainText.length === 0) {
    throw new Error('Token plaintext must be a non-empty string');
  }

  const key = parseEncryptionKey(rawKey);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH
  });

  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypt an AES-256-GCM encrypted token payload produced by encryptToken.
 * @param {string} payload
 * @param {string} rawKey
 * @returns {string}
 */
export function decryptToken(payload, rawKey) {
  if (typeof payload !== 'string' || !payload.trim()) {
    throw new Error('Encrypted token payload must be a non-empty string');
  }

  const key = parseEncryptionKey(rawKey);
  const parts = payload.split(':');
  if (parts.length !== 3 || parts.some((part) => !part || !BASE64_REGEX.test(part))) {
    throw new Error('Invalid encrypted token payload format');
  }

  const [ivB64, tagB64, cipherB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const cipherText = Buffer.from(cipherB64, 'base64');

  if (iv.length !== IV_LENGTH) {
    throw new Error('Invalid encrypted token IV length');
  }
  if (authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error('Invalid encrypted token auth tag length');
  }

  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH
    });
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(cipherText), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err) {
    throw new Error('Failed to decrypt token: invalid key or tampered payload', { cause: err });
  }
}
