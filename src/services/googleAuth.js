import { google } from 'googleapis';
import { getEnvConfig } from '../config/env.js';

export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/youtube.force-ssl'
];

/**
 * Create a per-request Google OAuth2 client.
 * @param {ReturnType<typeof getEnvConfig>} [config]
 */
export function createOAuthClient(config = getEnvConfig()) {
  return new google.auth.OAuth2(
    config.googleClientId,
    config.googleClientSecret,
    config.googleRedirectUri
  );
}

/**
 * Generate a Google OAuth consent URL for YouTube access.
 * @param {import('googleapis').Auth.OAuth2Client} oauthClient
 * @param {string} [state]
 * @returns {string}
 */
export function generateYouTubeAuthUrl(oauthClient, state) {
  return oauthClient.generateAuthUrl({
    access_type: 'offline',
    scope: YOUTUBE_SCOPES,
    prompt: 'consent',
    ...(state ? { state } : {})
  });
}

/**
 * Create an authenticated YouTube Data API v3 client for a user's tokens.
 * @param {{ accessToken?: string, refreshToken?: string }} tokens
 * @param {ReturnType<typeof getEnvConfig>} [config]
 */
export function createYouTubeClient({ accessToken, refreshToken }, config = getEnvConfig()) {
  const userOAuth = createOAuthClient(config);
  userOAuth.setCredentials({
    access_token: accessToken,
    refresh_token: refreshToken
  });

  return google.youtube({ version: 'v3', auth: userOAuth });
}
