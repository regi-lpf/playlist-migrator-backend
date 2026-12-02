import { Router } from 'express';
import { search } from '@regi_lpf/s2y-query';
import { getEnvConfig } from '../config/env.js';
import { createYouTubeClient } from '../services/googleAuth.js';
import {
  parseSpotifyPlaylistId,
  getSpotifyToken,
  getSpotifyPlaylistName,
  getSpotifyTracks
} from '../services/spotify.js';
import {
  delay,
  parseYouTubePlaylistId,
  getAuthenticatedUserId,
  createYouTubePlaylist,
  insertVideo
} from '../services/youtube.js';

/**
 * Create Express router for Spotify-to-YouTube migration endpoints.
 * @param {object} [deps]
 */
export function createMigrateRouter({
  config = getEnvConfig(),
  userQueues = new Map(),
  createYouTubeClient: createYouTubeClientFn = createYouTubeClient,
  getAuthenticatedUserId: getAuthenticatedUserIdFn = getAuthenticatedUserId,
  createYouTubePlaylist: createYouTubePlaylistFn = createYouTubePlaylist,
  insertVideo: insertVideoFn = insertVideo,
  getSpotifyToken: getSpotifyTokenFn = getSpotifyToken,
  getSpotifyPlaylistName: getSpotifyPlaylistNameFn = getSpotifyPlaylistName,
  getSpotifyTracks: getSpotifyTracksFn = getSpotifyTracks,
  searchVideos = search,
  delayFn = delay
} = {}) {
  const router = Router();

  router.post('/migrate/spotify-to-youtube', async (req, res) => {
    const { spotifyUrl, youtubeUrl } = req.body;
    const userAccessToken = req.cookies.accessToken;
    const userRefreshToken = req.cookies.refreshToken;

    if (!spotifyUrl || !userAccessToken || !userRefreshToken) {
      return res.status(400).json({ error: 'Spotify URL and YouTube tokens (via cookies) are required' });
    }

    const playlistId = parseSpotifyPlaylistId(spotifyUrl);
    if (!playlistId) {
      return res.status(400).json({ error: 'Invalid Spotify URL' });
    }

    let youtubeId = null;
    if (youtubeUrl) {
      youtubeId = parseYouTubePlaylistId(youtubeUrl);
      if (!youtubeId) {
        return res.status(400).json({ error: 'Invalid YouTube playlist URL' });
      }
    }

    const youtube = createYouTubeClientFn(
      { accessToken: userAccessToken, refreshToken: userRefreshToken },
      config
    );

    let userId;
    try {
      userId = await getAuthenticatedUserIdFn(youtube);
    } catch (err) {
      return res.status(500).json({ error: 'Could not retrieve user ID', details: err.message });
    }

    if (userQueues.has(userId) && userQueues.get(userId).pending) {
      return res.status(429).json({ error: 'Migration already in progress for this user' });
    }

    userQueues.set(userId, { pending: true });

    try {
      const spotifyToken = await getSpotifyTokenFn(
        config.spotifyClientId,
        config.spotifyClientSecret
      );
      const tracks = await getSpotifyTracksFn(spotifyToken, playlistId);

      if (!youtubeId) {
        const newPlaylistName = await getSpotifyPlaylistNameFn(spotifyToken, playlistId);
        youtubeId = await createYouTubePlaylistFn(youtube, newPlaylistName);
      }

      for (const t of tracks) {
        const q = `${t.artist} ${t.track}`;
        const ytRes = await searchVideos(q);
        const videoId = ytRes[0];

        if (videoId) {
          await insertVideoFn(youtube, youtubeId, videoId);
          await delayFn(300);
        }
      }

      res.json({ youtubePlaylistUrl: `https://www.youtube.com/playlist?list=${youtubeId}` });
    } catch (error) {
      console.log(error);
      res.status(500).json({ status: error.status, error: error.message || error.errors?.[0]?.message });
    } finally {
      userQueues.set(userId, { pending: false });
    }
  });

  return router;
}
