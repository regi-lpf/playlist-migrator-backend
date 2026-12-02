import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'bullmq';
import * as s2yQuery from '@regi_lpf/s2y-query';
import { getEnvConfig, validateEnv } from './config/env.js';
import { createDb } from './db/index.js';
import { createJobsRepository } from './db/jobsRepository.js';
import {
  MIGRATION_QUEUE_NAME,
  createRedisConnection,
  createMigrationQueue
} from './queue/migrationQueue.js';
import { decryptToken } from './services/crypto.js';
import { createYouTubeClient } from './services/googleAuth.js';
import {
  delay,
  createYouTubePlaylist,
  listPlaylistVideoIds,
  insertVideo
} from './services/youtube.js';

const DURATION_TOLERANCE_SEC = 15;

/**
 * Choose the best matching YouTube video ID from search results.
 * Supports both raw string ID arrays and detailed objects with durationSec.
 * @param {Array<string | { videoId?: string, id?: string, durationSec?: number }>} results
 * @param {number | null | undefined} durationMs
 * @returns {string | null}
 */
function pickBestVideoId(results, durationMs) {
  if (!Array.isArray(results) || results.length === 0) {
    return null;
  }

  if (typeof results[0] === 'string') {
    return results[0] || null;
  }

  const extractId = (item) => item?.videoId ?? item?.id ?? null;

  if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
    const targetSec = durationMs / 1000;
    let bestId = null;
    let bestDiff = Infinity;

    for (const item of results) {
      const id = extractId(item);
      if (!id || typeof item?.durationSec !== 'number' || !Number.isFinite(item.durationSec)) {
        continue;
      }
      const diff = Math.abs(item.durationSec - targetSec);
      if (diff <= DURATION_TOLERANCE_SEC && diff < bestDiff) {
        bestDiff = diff;
        bestId = id;
      }
    }

    if (bestId) {
      return bestId;
    }
  }

  return extractId(results[0]);
}

/**
 * Process a playlist migration job resumable across batches and restarts.
 * @param {string} jobId
 * @param {object} deps
 */
export async function processMigrationJob(jobId, deps = {}) {
  const {
    config = getEnvConfig(),
    jobsRepo,
    decryptToken: decryptTokenDep,
    decryptTokenFn = decryptTokenDep || decryptToken,
    createYouTubeClient: createYouTubeClientDep,
    createYouTubeClientFn = createYouTubeClientDep || createYouTubeClient,
    createYouTubePlaylist: createYouTubePlaylistDep,
    createYouTubePlaylistFn = createYouTubePlaylistDep || createYouTubePlaylist,
    listPlaylistVideoIds: listPlaylistVideoIdsDep,
    listPlaylistVideoIdsFn = listPlaylistVideoIdsDep || listPlaylistVideoIds,
    insertVideo: insertVideoDep,
    insertVideoFn = insertVideoDep || insertVideo,
    searchVideos,
    searchVideosFn = searchVideos || s2yQuery.searchDetailed || s2yQuery.search,
    delayFn = delay
  } = deps;

  const job = await jobsRepo.getJobById(jobId);
  if (!job || ['completed', 'failed'].includes(job.status)) {
    return;
  }

  const refreshToken = decryptTokenFn(job.encryptedRefreshToken, config.tokenEncryptionKey);
  const youtube = createYouTubeClientFn({ refreshToken }, config);

  await jobsRepo.setJobRunning(jobId);

  let youtubePlaylistId = job.youtubePlaylistId;
  let existingIds;

  if (!youtubePlaylistId) {
    youtubePlaylistId = await createYouTubePlaylistFn(youtube, job.playlistName);
    await jobsRepo.setYoutubePlaylistId(jobId, youtubePlaylistId);
    existingIds = new Set();
  } else {
    existingIds = await listPlaylistVideoIdsFn(youtube, youtubePlaylistId);
  }

  while (true) {
    const pendingTracks = await jobsRepo.getNextPendingTracks(jobId, 50);
    if (pendingTracks.length === 0) {
      break;
    }

    for (const track of pendingTracks) {
      let videoId = null;
      try {
        const trackName = track.trackName ?? track.track ?? '';
        const query = `${track.artist || ''} ${trackName}`.trim();
        const searchResults = await searchVideosFn(query);
        videoId = pickBestVideoId(searchResults, track.durationMs);

        if (!videoId) {
          await jobsRepo.markTrackStatus(jobId, track.id, {
            status: 'not_found',
            errorMessage: 'No matching YouTube video found'
          });
          continue;
        }

        if (existingIds.has(videoId)) {
          await jobsRepo.markTrackStatus(jobId, track.id, {
            status: 'skipped_duplicate',
            youtubeVideoId: videoId
          });
          continue;
        }

        await insertVideoFn(youtube, youtubePlaylistId, videoId);
        existingIds.add(videoId);
        await jobsRepo.markTrackStatus(jobId, track.id, {
          status: 'inserted',
          youtubeVideoId: videoId
        });
        await delayFn(300);
      } catch (err) {
        console.error(`Error processing track ${track.id} for job ${jobId}:`, err);
        await jobsRepo.markTrackStatus(jobId, track.id, {
          status: 'failed',
          youtubeVideoId: videoId,
          errorMessage: err.message || 'Insert failed'
        });
      }
    }
  }

  await jobsRepo.completeJob(jobId);
}

/**
 * Start a BullMQ worker consuming the playlist migration queue.
 * @param {object} deps
 * @returns {Worker}
 */
export function startMigrationWorker(deps = {}) {
  const config = deps.config || getEnvConfig();
  const connection = deps.connection || createRedisConnection(config.redisUrl);

  const worker = new Worker(
    MIGRATION_QUEUE_NAME,
    async (bullJob) => processMigrationJob(bullJob.data.jobId, deps),
    {
      connection,
      concurrency: 1
    }
  );

  worker.on('error', (err) => {
    console.error('Migration worker error:', err);
  });

  worker.on('failed', (job, err) => {
    console.error(`Migration job ${job?.id} failed:`, err);
  });

  return worker;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  validateEnv();
  const config = getEnvConfig();
  const { db } = createDb(config.databaseUrl);
  const jobsRepo = createJobsRepository(db);
  const queueConnection = createRedisConnection(config.redisUrl);
  const workerConnection = createRedisConnection(config.redisUrl);
  const migrationQueue = createMigrationQueue(queueConnection);

  startMigrationWorker({
    config,
    jobsRepo,
    migrationQueue,
    connection: workerConnection
  });
  console.log('Migration worker started');
}
