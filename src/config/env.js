import dotenv from 'dotenv';

dotenv.config();

export const REQUIRED_ENV_VARS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
  'CLIENT_ID',
  'CLIENT_SECRET',
  'DATABASE_URL',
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
  return {
    port: Number(rawEnv.PORT) || 3000,
    googleClientId: rawEnv.GOOGLE_CLIENT_ID,
    googleClientSecret: rawEnv.GOOGLE_CLIENT_SECRET,
    googleRedirectUri: rawEnv.GOOGLE_REDIRECT_URI,
    spotifyClientId: rawEnv.CLIENT_ID,
    spotifyClientSecret: rawEnv.CLIENT_SECRET,
    frontendUrl: rawEnv.FRONTEND_URL || 'https://regilpf-s2y.vercel.app',
    databaseUrl: rawEnv.DATABASE_URL,
    tokenEncryptionKey: rawEnv.TOKEN_ENCRYPTION_KEY
  };
}
