import { Router } from 'express';
import { getEnvConfig } from '../config/env.js';
import { createYouTubeClient } from '../services/googleAuth.js';
import { encryptToken } from '../services/crypto.js';
import { extractRequestAuth } from '../services/authSession.js';
import { enqueueMigrationJob } from '../queue/migrationQueue.js';
import {
  parseSpotifyPlaylistId,
  getSpotifyToken,
  getSpotifyPlaylistName,
  getSpotifyTracks
} from '../services/spotify.js';
import {
  parseYouTubePlaylistId,
  getAuthenticatedUserId
} from '../services/youtube.js';

/**
 * Create Express router for Spotify-to-YouTube migration endpoints.
 * @param {object} [deps]
 */
export function createMigrateRouter({
  config = getEnvConfig(),
  jobsRepo,
  migrationQueue,
  encryptToken: encryptTokenFn = encryptToken,
  enqueueMigrationJob: enqueueMigrationJobFn = enqueueMigrationJob,
  createYouTubeClient: createYouTubeClientFn = createYouTubeClient,
  getAuthenticatedUserId: getAuthenticatedUserIdFn = getAuthenticatedUserId,
  getSpotifyToken: getSpotifyTokenFn = getSpotifyToken,
  getSpotifyPlaylistName: getSpotifyPlaylistNameFn = getSpotifyPlaylistName,
  getSpotifyTracks: getSpotifyTracksFn = getSpotifyTracks
} = {}) {
  const router = Router();

  router.post('/migrate/spotify-to-youtube', async (req, res) => {
    const { spotifyUrl, youtubeUrl } = req.body || {};
    const auth = extractRequestAuth(req, config);

    if (!spotifyUrl || typeof spotifyUrl !== 'string' || !spotifyUrl.trim()) {
      return res.status(400).json({ error: 'Spotify URL is required' });
    }

    if (!auth?.refreshToken) {
      return res.status(401).json({ error: 'YouTube authentication required' });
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
      { accessToken: auth.accessToken, refreshToken: auth.refreshToken },
      config
    );

    let userId;
    try {
      userId = await getAuthenticatedUserIdFn(youtube);
    } catch (err) {
      const status = err?.status ?? err?.code ?? err?.response?.status;
      if (
        status === 401 ||
        status === 403 ||
        /invalid_grant|unauthorized|invalid credentials/i.test(String(err?.message || ''))
      ) {
        return res.status(401).json({
          error: 'YouTube authentication expired or invalid. Please sign in again.'
        });
      }
      console.error('Error retrieving authenticated YouTube user ID:', err);
      return res.status(502).json({ error: 'Could not verify YouTube channel' });
    }

    try {
      const activeJob = await jobsRepo.findActiveJobForUser(userId);
      if (activeJob) {
        return res.status(429).json({
          error: 'Migration already in progress for this user',
          jobId: activeJob.id
        });
      }

      let playlistName;
      let tracks;
      try {
        const spotifyToken = await getSpotifyTokenFn(
          config.spotifyClientId,
          config.spotifyClientSecret
        );
        [playlistName, tracks] = await Promise.all([
          getSpotifyPlaylistNameFn(spotifyToken, playlistId),
          getSpotifyTracksFn(spotifyToken, playlistId)
        ]);
      } catch (spotifyError) {
        const spotifyStatus = spotifyError?.status ?? spotifyError?.response?.status;
        if (spotifyStatus === 404 || spotifyStatus === 403) {
          return res.status(404).json({ error: 'Spotify playlist not found or is private' });
        }
        if (spotifyStatus === 429) {
          return res.status(503).json({ error: 'Spotify API rate limit reached. Please retry shortly.' });
        }
        throw spotifyError;
      }

      const encryptedRefreshToken = encryptTokenFn(
        auth.refreshToken,
        config.tokenEncryptionKey
      );

      let job;
      try {
        job = await jobsRepo.createJobWithTracks({
          youtubeUserId: userId,
          spotifyPlaylistId: playlistId,
          youtubePlaylistId: youtubeId,
          playlistName,
          encryptedRefreshToken,
          tracks
        });
      } catch (error) {
        if (error?.code === '23505') {
          const active = await jobsRepo.findActiveJobForUser(userId);
          return res.status(429).json({
            error: 'Migration already in progress for this user',
            jobId: active?.id ?? null
          });
        }
        throw error;
      }

      try {
        await enqueueMigrationJobFn(migrationQueue, job.id);
      } catch (queueErr) {
        await jobsRepo.failJob?.(job.id, 'Failed to enqueue migration job');
        throw queueErr;
      }

      return res.status(202).json({
        jobId: job.id,
        status: job.status,
        totalTracks: tracks.length
      });
    } catch (error) {
      console.error('Error queueing migration job:', error);
      return res.status(500).json({ error: 'Failed to enqueue playlist migration' });
    }
  });

  return router;
}
