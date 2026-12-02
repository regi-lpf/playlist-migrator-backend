import dotenv from 'dotenv';

dotenv.config();

export const REQUIRED_ENV_VARS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
  'CLIENT_ID',
  'CLIENT_SECRET',
  'DATABASE_URL',
  'REDIS_URL',
  'TOKEN_ENCRYPTION_KEY'
];

/**
 * Validate that all required environment variables are present and non-empty.
 * @param {Record<string, string | undefined>} [rawEnv]
 */
export function validateEnv(rawEnv = process.env) {
  const missing = REQUIRED_ENV_VARS.filter((key) => !rawEnv[key]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}

/**
 * Build normalized application configuration from environment variables.
 * @param {Record<string, string | undefined>} [rawEnv]
 */
export function getEnvConfig(rawEnv = process.env) {
  const normalizedOrigins = (rawEnv.FRONTEND_URL || 'https://regi-lpf-s2y.vercel.app')
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const frontendUrl = normalizedOrigins[0] || 'https://regi-lpf-s2y.vercel.app';
  const originCandidates = normalizedOrigins.length > 0 ? normalizedOrigins : [frontendUrl];

  const expandedOrigins = [];
  for (const origin of originCandidates) {
    expandedOrigins.push(origin);
    const loopbackMatch = origin.match(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/);
    if (loopbackMatch) {
      const siblingHost = loopbackMatch[1] === 'localhost' ? '127.0.0.1' : 'localhost';
      const portSuffix = loopbackMatch[2] || '';
      expandedOrigins.push(`http://${siblingHost}${portSuffix}`);
    }
  }
  const allowedOrigins = Array.from(new Set(expandedOrigins));

  return {
    port: Number(rawEnv.PORT) || 3000,
    googleClientId: rawEnv.GOOGLE_CLIENT_ID,
    googleClientSecret: rawEnv.GOOGLE_CLIENT_SECRET,
    googleRedirectUri: rawEnv.GOOGLE_REDIRECT_URI,
    spotifyClientId: rawEnv.CLIENT_ID,
    spotifyClientSecret: rawEnv.CLIENT_SECRET,
    frontendUrl,
    allowedOrigins,
    databaseUrl: rawEnv.DATABASE_URL,
    redisUrl: rawEnv.REDIS_URL,
    tokenEncryptionKey: rawEnv.TOKEN_ENCRYPTION_KEY,
    runWorker: rawEnv.RUN_WORKER !== 'false',
    dailyQuotaLimit: Number(rawEnv.YOUTUBE_DAILY_QUOTA_LIMIT) || 9500
  };
}
