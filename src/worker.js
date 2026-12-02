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
  createMigrationQueue,
  enqueueMigrationJob
} from './queue/migrationQueue.js';
import { decryptToken } from './services/crypto.js';
import { createYouTubeClient } from './services/googleAuth.js';
import { isQuotaExceededError, getNextMidnightPacificDate, createQuotaTracker } from './services/quota.js';
import {
  delay,
  createYouTubePlaylist,
  listPlaylistVideoIds,
  insertVideo
} from './services/youtube.js';

const DURATION_TOLERANCE_SEC = 15;
const PLAYLIST_INSERT_UNITS = 50;
const PLAYLIST_ITEMS_LIST_UNITS = 1;
const PLAYLIST_ITEMS_INSERT_UNITS = 50;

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
 * Determine whether an error indicates revoked or expired YouTube OAuth credentials.
 * @param {unknown} err
 * @returns {boolean}
 */
function isFatalAuthError(err) {
  return (
    (err?.code ?? err?.status ?? err?.response?.status) === 401 ||
    /invalid_grant|unauthorized|invalid credentials/i.test(String(err?.message || ''))
  );
}

/**
 * Process a playlist migration job resumable across batches, restarts, and daily quota resets.
 * @param {string} jobId
 * @param {object} deps
 */
export async function processMigrationJob(jobId, deps = {}) {
  const {
    config = getEnvConfig(),
    jobsRepo,
    migrationQueue,
    enqueueMigrationJob: enqueueMigrationJobDep,
    enqueueMigrationJobFn = enqueueMigrationJobDep || enqueueMigrationJob,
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
    delayFn = delay,
    nowFn = () => new Date(),
    quotaTracker = deps.quotaTracker || createQuotaTracker(deps.redis || null)
  } = deps;

  const job = await jobsRepo.getJobById(jobId);
  if (!job || ['completed', 'failed'].includes(job.status)) {
    return;
  }

  const pauseAndScheduleResume = async () => {
    const currentNow = nowFn();
    const resumeAt = getNextMidnightPacificDate(currentNow);
    await jobsRepo.pauseJobForQuota(jobId, resumeAt);
    const delayMs = Math.max(1000, resumeAt.getTime() - currentNow.getTime());
    await enqueueMigrationJobFn(migrationQueue, jobId, delayMs);
  };

  try {
    const refreshToken = decryptTokenFn(job.encryptedRefreshToken, config.tokenEncryptionKey);
    const youtube = createYouTubeClientFn({ refreshToken }, config);

    await jobsRepo.setJobRunning(jobId);

    let youtubePlaylistId = job.youtubePlaylistId;
    let existingIds;

    if (!youtubePlaylistId) {
      if (!(await quotaTracker.canSpend(PLAYLIST_INSERT_UNITS, config?.dailyQuotaLimit, nowFn()))) {
        await pauseAndScheduleResume();
        return;
      }
      youtubePlaylistId = await createYouTubePlaylistFn(youtube, job.playlistName);
      await quotaTracker.recordSpend(PLAYLIST_INSERT_UNITS, nowFn());
      await jobsRepo.setYoutubePlaylistId(jobId, youtubePlaylistId);
      existingIds = new Set();
    } else {
      existingIds = await listPlaylistVideoIdsFn(youtube, youtubePlaylistId, {
        onPage: async () => {
          await quotaTracker.recordSpend(PLAYLIST_ITEMS_LIST_UNITS, nowFn());
        }
      });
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

          if (!(await quotaTracker.canSpend(PLAYLIST_ITEMS_INSERT_UNITS, config?.dailyQuotaLimit, nowFn()))) {
            await pauseAndScheduleResume();
            return;
          }

          await insertVideoFn(youtube, youtubePlaylistId, videoId);
          await quotaTracker.recordSpend(PLAYLIST_ITEMS_INSERT_UNITS, nowFn());
          existingIds.add(videoId);
          await jobsRepo.markTrackStatus(jobId, track.id, {
            status: 'inserted',
            youtubeVideoId: videoId
          });
          await delayFn(300);
        } catch (err) {
          if (isQuotaExceededError(err)) {
            await pauseAndScheduleResume();
            return;
          }
          if (isFatalAuthError(err)) {
            await jobsRepo.failJob?.(jobId, 'YouTube authorization expired or was revoked');
            return;
          }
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
  } catch (err) {
    if (isQuotaExceededError(err)) {
      await pauseAndScheduleResume();
      return;
    }
    await jobsRepo.failJob?.(jobId, err?.message || 'Migration failed');
    throw err;
  }
}

/**
 * Start a BullMQ worker consuming the playlist migration queue.
 * @param {object} deps
 * @returns {Worker}
 */
export function startMigrationWorker(deps = {}) {
  const config = deps.config || getEnvConfig();
  const connection = deps.connection || createRedisConnection(config.redisUrl);
  const quotaTracker = deps.quotaTracker || createQuotaTracker(deps.redis || null);

  const worker = new Worker(
    MIGRATION_QUEUE_NAME,
    async (bullJob) => processMigrationJob(bullJob.data.jobId, { ...deps, quotaTracker }),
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

/**
 * Create an idempotent graceful shutdown handler for HTTP server, worker, queue, Redis, and DB pool.
 * @param {object} [resources]
 * @returns {(signal?: string) => Promise<void>}
 */
export function createShutdownHandler({
  server,
  worker,
  migrationQueue,
  redisConnections = [],
  pool
} = {}) {
  let shutdownPromise = null;

  return async function shutdown(signal) {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      const runSafe = async (fn) => {
        try {
          await fn();
        } catch (err) {
          console.error(`Shutdown cleanup error${signal ? ` (${signal})` : ''}:`, err);
        }
      };

      if (server?.close) {
        await runSafe(() => new Promise((resolve, reject) => {
          let settled = false;
          const done = (err) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve();
          };
          try {
            const result = server.close(done);
            if (result && typeof result.then === 'function') {
              result.then(() => done(), done);
            } else if (server.close.length === 0) {
              done();
            }
          } catch (err) {
            done(err);
          }
        }));
      }

      if (worker?.close) {
        await runSafe(() => worker.close());
      }

      if (migrationQueue?.close) {
        await runSafe(() => migrationQueue.close());
      }

      const redisTasks = [];
      for (const conn of redisConnections) {
        if (conn?.quit) {
          redisTasks.push(runSafe(() => conn.quit()));
        }
      }
      await Promise.all(redisTasks);

      if (pool?.end) {
        await runSafe(() => pool.end());
      }
    })();

    return shutdownPromise;
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  validateEnv();
  const config = getEnvConfig();
  const { pool, db } = createDb(config.databaseUrl);
  const jobsRepo = createJobsRepository(db);
  const queueConnection = createRedisConnection(config.redisUrl);
  const workerConnection = createRedisConnection(config.redisUrl);
  const migrationQueue = createMigrationQueue(queueConnection);

  const worker = startMigrationWorker({
    config,
    jobsRepo,
    migrationQueue,
    connection: workerConnection,
    redis: queueConnection
  });

  const shutdown = createShutdownHandler({
    worker,
    migrationQueue,
    redisConnections: [queueConnection, workerConnection],
    pool
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      shutdown(signal).then(
        () => process.exit(0),
        (err) => {
          console.error(`Error during ${signal} shutdown:`, err);
          process.exit(1);
        }
      );
    });
  }

  console.log('Migration worker started');
}
