import { Router } from 'express';
import { getEnvConfig } from '../config/env.js';
import { createOAuthClient, generateYouTubeAuthUrl } from '../services/googleAuth.js';
import {
  createHandoffStore,
  issueSessionToken,
  extractRequestAuth
} from '../services/authSession.js';

function getCookieOptions(req, config, maxAge) {
  const isSecure = Boolean(req.secure || String(config.frontendUrl || '').startsWith('https://'));
  return {
    httpOnly: true,
    secure: isSecure,
    sameSite: isSecure ? 'None' : 'Lax',
    maxAge
  };
}

/**
 * Create Express router for Google/YouTube OAuth endpoints.
 * @param {object} [deps]
 */
export function createAuthRouter({
  config = getEnvConfig(),
  redis = null,
  handoffStore = createHandoffStore(redis),
  createOAuthClientFn = createOAuthClient,
  generateYouTubeAuthUrlFn = generateYouTubeAuthUrl
} = {}) {
  const router = Router();

  router.get('/auth/youtube', async (req, res, next) => {
    try {
      const oauth2Client = createOAuthClientFn(config);
      const state = await handoffStore.createOAuthState();
      const url = generateYouTubeAuthUrlFn(oauth2Client, state);
      res.redirect(url);
    } catch (err) {
      next(err);
    }
  });

  router.get('/oauth2callback', async (req, res) => {
    const { code, state } = req.query;

    try {
      if (
        typeof code !== 'string' ||
        code.length === 0 ||
        typeof state !== 'string' ||
        !(await handoffStore.consumeOAuthState(state))
      ) {
        return res.status(400).json({ error: 'Invalid or missing OAuth code or state' });
      }

      const oauth2Client = createOAuthClientFn(config);
      const { tokens } = await oauth2Client.getToken(code);

      if (!tokens?.refresh_token) {
        return res.status(400).json({
          error: 'Google OAuth did not return a refresh token; please re-consent'
        });
      }

      if (tokens.access_token) {
        res.cookie('accessToken', tokens.access_token, getCookieOptions(req, config, 1000 * 60 * 60));
      }

      res.cookie(
        'refreshToken',
        tokens.refresh_token,
        getCookieOptions(req, config, 1000 * 60 * 60 * 24 * 30)
      );

      const sessionToken = issueSessionToken(
        { accessToken: tokens.access_token, refreshToken: tokens.refresh_token },
        config.tokenEncryptionKey
      );
      const handoffCode = await handoffStore.saveHandoff(sessionToken);

      return res.redirect(
        302,
        `${config.frontendUrl}/youtube-auth-success.html#code=${encodeURIComponent(handoffCode)}`
      );
    } catch (err) {
      console.error('OAuth callback error:', err);
      return res.status(500).json({ error: 'Failed to complete YouTube authentication' });
    }
  });

  router.post('/auth/exchange', async (req, res, next) => {
    try {
      const { code } = req.body || {};
      const sessionToken = await handoffStore.consumeHandoff(code);
      res.set('Cache-Control', 'no-store');
      if (!sessionToken) {
        return res.status(401).json({ error: 'Invalid or expired authentication handoff code' });
      }
      return res.status(200).json({ sessionToken });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/check-auth', (req, res) => {
    const auth = extractRequestAuth(req, config);
    if (!auth?.refreshToken) {
      return res.sendStatus(401);
    }
    return res.sendStatus(200);
  });

  return router;
}
