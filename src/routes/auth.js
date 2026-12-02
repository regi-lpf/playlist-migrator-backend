import { Router } from 'express';
import { getEnvConfig } from '../config/env.js';
import { createOAuthClient, generateYouTubeAuthUrl } from '../services/googleAuth.js';

/**
 * Create Express router for Google/YouTube OAuth endpoints.
 * @param {object} [deps]
 */
export function createAuthRouter({
  config = getEnvConfig(),
  createOAuthClientFn = createOAuthClient,
  generateYouTubeAuthUrlFn = generateYouTubeAuthUrl
} = {}) {
  const router = Router();

  router.get('/auth/youtube', (req, res) => {
    const oauth2Client = createOAuthClientFn(config);
    const url = generateYouTubeAuthUrlFn(oauth2Client);
    res.redirect(url);
  });

  router.get('/oauth2callback', async (req, res) => {
    const { code } = req.query;
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'Missing OAuth authorization code' });
    }

    try {
      const oauth2Client = createOAuthClientFn(config);
      const { tokens } = await oauth2Client.getToken(code);
      const { access_token, refresh_token } = tokens;

      if (access_token) {
        res.cookie('accessToken', access_token, {
          httpOnly: true,
          secure: true,
          sameSite: 'None',
          maxAge: 1000 * 60 * 60
        });
      }

      if (refresh_token) {
        res.cookie('refreshToken', refresh_token, {
          httpOnly: true,
          secure: true,
          sameSite: 'None',
          maxAge: 1000 * 60 * 60 * 24 * 30
        });
      }

      res.redirect(`${config.frontendUrl}/youtube-auth-success.html`);
    } catch (err) {
      console.error('OAuth callback error:', err);
      res.status(500).json({ error: 'Failed to complete YouTube authentication' });
    }
  });

  router.get('/check-auth', (req, res) => {
    if (!req.cookies.accessToken && !req.cookies.refreshToken) {
      return res.sendStatus(401);
    }
    res.sendStatus(200);
  });

  return router;
}
